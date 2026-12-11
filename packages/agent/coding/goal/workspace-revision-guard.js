'use strict';

const { GoalStatus, GoalPhase } = require('./goal-state');

function isWorkspaceRevisionError(error) {
  return Boolean(error && typeof error === 'object'
    && (error.code === 'WORKSPACE_REVISION_ERROR' || error.code === 'WORKSPACE_NOT_GIT'
      || error.name === 'WorkspaceRevisionError' || error.name === 'WorkspaceNotGitError'));
}

function deepFreezeLocal(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreezeLocal(child);
  return value;
}

function degradedSnapshot(base, error) {
  const degraded = { code: error.code, message: String(error.message).slice(0, 500) };
  return { snapshot: deepFreezeLocal({ ...base, degraded }), degraded };
}

async function captureOrDegrade({
  workspaceRevision, method = 'capture', cwd, previous = null, fallback = null, onDegraded,
}) {
  try {
    return await workspaceRevision[method](previous ? { cwd, previous } : { cwd });
  } catch (error) {
    if (!isWorkspaceRevisionError(error)) throw error;
    const base = previous || fallback;
    if (!base || typeof base !== 'object') throw error;
    const { snapshot, degraded } = degradedSnapshot(base, error);
    if (onDegraded) onDegraded(degraded);
    return snapshot;
  }
}

async function captureStartOrCancel({ controller, goalId, options }) {
  try {
    return await controller.workspaceRevision.capture({ cwd: options.cwd });
  } catch (error) {
    if (error?.code === 'WORKSPACE_NOT_GIT') {
      await controller.cancel(goalId, {
        reason: 'durable_workspace_unsupported',
        idempotencyKey: `unsupported-workspace:${goalId}`,
      });
    }
    throw error;
  }
}

async function releaseAbortedDrive({ controller, goalId, attemptNo, error }) {
  try {
    const currentSnapshot = await controller.getSnapshot(goalId);
    await controller.decision(currentSnapshot, attemptNo, {
      status: GoalStatus.ACTIVE, phase: GoalPhase.IDLE, statusReason: 'drive_aborted', eventType: 'goal.drive_aborted',
      payload: { code: error?.code || 'ERROR', message: String(error?.message || error).slice(0, 500) },
      releaseLease: true,
    });
  } catch {
    /* expected: lease release is best-effort; the original error stays primary */
  }
}

module.exports = { isWorkspaceRevisionError, degradedSnapshot, captureOrDegrade, captureStartOrCancel, releaseAbortedDrive };
