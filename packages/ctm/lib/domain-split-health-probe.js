'use strict';

const path = require('node:path');
const { execFile } = require('./process-launch');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

async function runDomainSplitHealthProbe({
  dbPath,
  backupDir,
  nodePath = process.execPath,
  cliPath = path.join(__dirname, '..', 'bin', 'run-domain-split-migration.js'),
  timeoutMs = 30_000,
} = {}) {
  if (!dbPath) throw new Error('domain-split-health-probe: dbPath is required');
  const args = [cliPath, '--health', '--db', dbPath];
  if (backupDir) args.push('--backup-dir', backupDir);
  const { stdout } = await execFileAsync(nodePath, args, {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  return JSON.parse(String(stdout || '').trim());
}

module.exports = { runDomainSplitHealthProbe };
