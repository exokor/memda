'use strict';

const { createShellActionPlan, SHELL_PARSER_REVISION } = require('@memda/shared/shell-action-plan');
const { evaluateMemdaActionPlan, getPermissionBridgeStats } = require('./memda-action-plan-policy');
const { getExecutionGrantStats } = require('@memda/agent/coding/execution-grant');
const { defaultArtifactAuthorityRegistry } = require('./memda-artifact-authority-registry');
const { getPermissionReplyLifecycleStats } = require('./memda-permission-reply');

async function buildPermissionBridgeDoctor({ orphanedPermissions = 0 } = {}) {
  const action = (index, effectiveExecutable, effectiveArgv = []) => ({
    index,
    argv: [effectiveExecutable, ...effectiveArgv],
    effectiveExecutable,
    effectiveArgv,
  });
  const plan = createShellActionPlan({
    cwd: '/tmp/ctm-permission-doctor',
    projectRoot: '/tmp/ctm-permission-doctor',
    rawCommand: 'cd /tmp && rm fixture && ls',
    actions: [action(0, 'cd', ['/tmp']), action(1, 'rm', ['fixture']), action(2, 'ls')],
  });
  const synthetic = await evaluateMemdaActionPlan({
    plan,
    recordStats: false,
    decideAction: async (current) => current.effectiveExecutable === 'rm'
      ? { decision: 'ask', decidedBy: 'synthetic-floor', reason: 'uncovered destructive action' }
      : { decision: 'allow', decidedBy: 'synthetic-readonly' },
  });
  const syntheticReady = synthetic.decision === 'ask'
    && synthetic.coverage.length === 3
    && synthetic.coverage[1]?.decision === 'ask';
  const artifactAuthority = defaultArtifactAuthorityRegistry.snapshot();
  return {
    ok: syntheticReady,
    schemaVersion: 2,
    parserRevision: SHELL_PARSER_REVISION,
    checks: [
      { id: 'schema', status: 'ready', detail: 'ShellActionPlan and terminal decision schema v2' },
      { id: 'parser_revision', status: 'ready', detail: SHELL_PARSER_REVISION },
      {
        id: 'synthetic_compound_coverage',
        status: syntheticReady ? 'ready' : 'error',
        detail: syntheticReady ? 'leading allow did not cover trailing delete' : 'compound coverage invariant failed',
        coverage: synthetic.coverage,
      },
      {
        id: 'artifact_authority_pairing',
        status: artifactAuthority.paired ? 'ready' : 'warning',
        detail: artifactAuthority.paired
          ? `paired signer/verifier ${artifactAuthority.kidPrefix}`
          : `artifact cleanup remains ask-only (${artifactAuthority.lastErrorCode || 'not paired'})`,
      },
      {
        id: 'permission_reply_identity',
        status: 'ready',
        detail: `schema v2 exact intent CAS; schema v1 ${process.env.MEMDA_PERMISSION_REPLY_V1_ACCEPT === '0' ? 'disabled' : 'temporary compatibility'}`,
      },
      {
        id: 'permission_wait_watchdog_contract',
        status: 'ready',
        detail: 'draining_to_park, awaiting_permission, and forwarding_permission are excluded from execution silence',
      },
      {
        id: 'open_orphan_permissions',
        status: Number(orphanedPermissions) > 0 ? 'warning' : 'ready',
        detail: Number(orphanedPermissions) > 0
          ? `${Number(orphanedPermissions)} open permission request(s) are awaiting reconciliation`
          : 'no orphaned permission requests detected',
        count: Number(orphanedPermissions) || 0,
      },
    ],
    counters: {
      ...getPermissionBridgeStats(),
      executionGrants: getExecutionGrantStats(),
      artifactAuthority,
      permissionReplies: getPermissionReplyLifecycleStats(),
      orphanedPermissions: Number(orphanedPermissions) || 0,
    },
  };
}

module.exports = { buildPermissionBridgeDoctor };
