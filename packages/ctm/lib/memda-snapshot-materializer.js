'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('./process-launch');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

function snapshotForkPath(childSessionId, { home = os.homedir() } = {}) {
  return path.join(home, '.memda', 'forks', 'snapshots', String(childSessionId));
}

async function clearTarget(targetPath, { preserveGit = false } = {}) {
  await fs.mkdir(targetPath, { recursive: true });
  const entries = await fs.readdir(targetPath);
  await Promise.all(entries.filter((entry) => !(preserveGit && entry === '.git'))
    .map((entry) => fs.rm(path.join(targetPath, entry), { recursive: true, force: true })));
}

async function materializeBoundarySnapshot({ boundary, targetPath, preserveGit = false } = {}) {
  const repoDir = boundary?.worktree?.repoDir;
  const commit = boundary?.worktree?.commit;
  if (!repoDir || !commit) {
    const error = new Error('The selected turn has no materializable workspace snapshot');
    error.code = 'workspace_snapshot_unavailable';
    throw error;
  }
  await clearTarget(targetPath, { preserveGit });
  const archive = path.join(os.tmpdir(), `memda-fork-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tar`);
  try {
    await execFileAsync('git', ['-C', repoDir, 'archive', '--format=tar', '-o', archive, commit]);
    await execFileAsync('tar', ['-xf', archive, '-C', targetPath]);
  } catch (cause) {
    const error = new Error(`Workspace snapshot materialization failed: ${cause.message}`);
    error.code = 'workspace_materialization_failed';
    error.cause = cause;
    throw error;
  } finally {
    await fs.rm(archive, { force: true }).catch(() => {});
  }
  return { cwd: targetPath, commit, repoDir };
}

module.exports = { snapshotForkPath, clearTarget, materializeBoundarySnapshot };
