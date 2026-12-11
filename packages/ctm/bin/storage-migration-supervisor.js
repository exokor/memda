#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
// The tools root comes from the marker walk, never a `..` depth count.
const { resolveRepoRoot, binScript } = require('@memda/shared/repo-root');
const { spawn, execFileSync } = require('child_process');
const Database = require('better-sqlite3');
const {
  atomicWriteJson,
  ensureDir,
  migrationPaths,
  safeReadJson,
} = require('../lib/storage-migration');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : '';
}

const journalPath = arg('--journal');
const dryRun = process.argv.includes('--dry-run');
if (!journalPath) {
  console.error('Usage: storage-migration-supervisor.js --journal <path> [--dry-run]');
  process.exit(2);
}

const repoRoot = resolveRepoRoot(__dirname);
const envPath = path.join(repoRoot, '.env');
const plan = safeReadJson(journalPath);
if (!plan || !plan.id) {
  console.error(`Invalid migration journal: ${journalPath}`);
  process.exit(2);
}

const paths = migrationPaths(process.env);
let journal = {
  ...plan,
  state: dryRun ? 'dry_run' : 'running',
  supervisor_pid: process.pid,
  started_at: new Date().toISOString(),
  phases: Array.isArray(plan.phases) ? plan.phases : [],
};
let heartbeatTimer = null;
let originalEnv = '';
let rollbackNeeded = false;

function writeJournal(extra = {}) {
  journal = { ...journal, ...extra, updated_at: new Date().toISOString() };
  atomicWriteJson(journalPath, journal);
  atomicWriteJson(paths.activeJournalPath, journal);
}

function writeLock(state = journal.state || 'running') {
  atomicWriteJson(paths.lockPath, {
    id: plan.id,
    pid: process.pid,
    state,
    allow_start: journal.allow_start === true,
    journal_path: journalPath,
    started_at: journal.started_at,
    heartbeat_at: new Date().toISOString(),
  });
}

function phase(name, detail = {}) {
  journal.phases.push({ name, at: new Date().toISOString(), ...detail });
  writeJournal();
  writeLock();
}

function startHeartbeat() {
  ensureDir(paths.controlDir);
  writeLock();
  heartbeatTimer = setInterval(() => writeLock(), 10_000);
  heartbeatTimer.unref();
}

function stopHeartbeat(state) {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  writeLock(state);
}

function requestJson(port, pathname, { method = 'GET', body = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      timeout: timeoutMs,
      headers: payload ? {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode || 0, body: raw, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function isPortReady(port) {
  return requestJson(port, '/api/health', { timeoutMs: 1000 })
    .then(r => r.status >= 200 && r.status < 500)
    .catch(() => false);
}

async function waitForPort(port, desired, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await isPortReady(port);
    if (ready === desired) return true;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

function copyDirContents(src, dst) {
  if (!src || !fs.existsSync(src)) return;
  const source = path.resolve(src);
  const target = path.resolve(dst);
  if (target === source || target.startsWith(source + path.sep)) {
    throw new Error(`Target data directory must not be inside source directory: ${target}`);
  }
  ensureDir(target);
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    const to = path.join(target, name);
    fs.cpSync(from, to, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
    });
  }
}

function copyFileAcrossDevices(src, dst) {
  ensureDir(path.dirname(dst));
  if (fs.existsSync(dst)) {
    const fromStat = fs.statSync(src);
    const toStat = fs.statSync(dst);
    if (fromStat.size === toStat.size) return;
    throw new Error(`Backup target already exists with different size: ${dst}`);
  }
  fs.copyFileSync(src, dst);
  try { fs.utimesSync(dst, fs.statSync(src).atime, fs.statSync(src).mtime); } catch {}
}

function isBackupFile(service, name) {
  if (service.name === 'ctm') return /^(task-manager-.+\.db(?:\.gz)?|images-.+\.tar\.gz)$/i.test(String(name || ''));
  if (service.name === 'memda') return /^memda-brain-.+\.db$/i.test(String(name || ''));
  return false;
}

function copyBackupFiles(service) {
  if (!service || !service.backup_dir_changed || !service.move_backups) return;
  const source = path.resolve(service.current_backup_dir || '');
  const target = path.resolve(service.target_backup_dir || '');
  if (!source || !target || source === target) return;
  if (!fs.existsSync(source)) return;
  if (target.startsWith(source + path.sep)) {
    throw new Error(`Target backup directory must not be inside source directory: ${target}`);
  }
  ensureDir(target);
  for (const name of fs.readdirSync(source)) {
    if (!isBackupFile(service, name)) continue;
    copyFileAcrossDevices(path.join(source, name), path.join(target, name));
  }
}

function verifySqlite(dbPath) {
  const d = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    const result = d.pragma('quick_check', { simple: true });
    if (result !== 'ok') throw new Error(`quick_check returned ${result}`);
  } finally {
    d.close();
  }
}

function readEnvFile() {
  try { return fs.readFileSync(envPath, 'utf8'); } catch { return '# Memda configuration\n'; }
}

function updateEnvFile(services) {
  originalEnv = readEnvFile();
  const removeKeys = new Set(['CTM_DATA_DIR', 'MEMDA_DATA_DIR', 'CTM_BACKUP_DIR', 'MEMDA_BACKUP_DIR']);
  const lines = originalEnv.split('\n').filter(line => {
    const m = line.match(/^\s*#?\s*([A-Z0-9_]+)\s*=/);
    return !m || !removeKeys.has(m[1]);
  });
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  lines.push('');
  if (services.ctm?.target_data_dir) lines.push(`CTM_DATA_DIR=${services.ctm.target_data_dir}`);
  if (services.memda?.target_data_dir) lines.push(`MEMDA_DATA_DIR=${services.memda.target_data_dir}`);
  if (services.ctm?.target_backup_dir) lines.push(`CTM_BACKUP_DIR=${services.ctm.target_backup_dir}`);
  if (services.memda?.target_backup_dir) lines.push(`MEMDA_BACKUP_DIR=${services.memda.target_backup_dir}`);
  const next = lines.join('\n') + '\n';
  const tmp = `${envPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, envPath);
}

function rollbackEnv() {
  if (!originalEnv) return;
  const tmp = `${envPath}.${process.pid}.rollback.tmp`;
  fs.writeFileSync(tmp, originalEnv, { mode: 0o600 });
  fs.renameSync(tmp, envPath);
}

function stopCtm(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || n === process.pid) return;
  try { process.kill(n, 'SIGTERM'); } catch {}
  setTimeout(() => { try { process.kill(n, 'SIGKILL'); } catch {} }, 5000).unref();
}

function startCtm() {
  if (process.env.CTM_MANAGED_BY_LAUNCHD === '1') {
    const rawLabel = process.env.CTM_LAUNCHD_LABEL || 'com.memda.server';
    const label = /^[A-Za-z0-9._-]+$/.test(rawLabel) ? rawLabel : 'com.memda.server';
    const uid = String(process.getuid() >>> 0);
    try { execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], { stdio: 'ignore', timeout: 8000 }); return; } catch {}
  }
  const child = spawn(binScript('ctm-launch.sh', __dirname, { root: repoRoot }), [], {
    cwd: repoRoot,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, CTM_STORAGE_MIGRATION_BYPASS: '1' },
  });
  child.unref();
}

async function stopMemda() {
  try { await requestJson(Number(process.env.CTM_PORT || 3456), '/api/stop/memda', { method: 'POST', timeoutMs: 8000 }); } catch {}
}

function verifyPlanPaths(services) {
  for (const service of Object.values(services)) {
    if (!service) continue;
    if (!service.data_dir_changed && !service.backup_dir_changed) continue;
    if (service.data_dir_changed && !service.target_data_dir) throw new Error(`${service.name} target data dir is required`);
    if (service.backup_dir_changed && !service.target_backup_dir) throw new Error(`${service.name} target backup dir is required`);
    if (service.data_dir_changed) ensureDir(service.target_data_dir);
    const backupInsideTargetData = service.data_dir_changed
      && service.target_backup_dir
      && path.resolve(service.target_backup_dir).startsWith(path.resolve(service.target_data_dir) + path.sep);
    if (service.backup_dir_changed && !backupInsideTargetData) ensureDir(service.target_backup_dir);
    if (service.data_dir_changed && fs.existsSync(service.target_db_path)) {
      throw new Error(`${service.label || service.name} target database already exists: ${service.target_db_path}`);
    }
  }
}

async function apply() {
  startHeartbeat();
  writeJournal({ state: dryRun ? 'dry_run' : 'running' });
  phase('validate');
  verifyPlanPaths(plan.services || {});
  if (dryRun) {
    writeJournal({ state: 'completed', completed_at: new Date().toISOString(), dry_run: true });
    stopHeartbeat('completed');
    return;
  }

  rollbackNeeded = true;
  phase('stop_memda');
  await stopMemda();

  phase('stop_ctm');
  stopCtm(plan.ctm_pid);
  await waitForPort(Number(process.env.CTM_PORT || 3456), false, 12_000);

  phase('copy_live_data');
  for (const service of Object.values(plan.services || {})) {
    if (!service.data_dir_changed) continue;
    copyDirContents(service.current_data_dir, service.target_data_dir);
  }

  phase('verify_sqlite');
  for (const service of Object.values(plan.services || {})) {
    if (!service.data_dir_changed) continue;
    verifySqlite(service.target_db_path);
  }

  phase('copy_backup_snapshots');
  for (const service of Object.values(plan.services || {})) {
    copyBackupFiles(service);
  }

  phase('update_env');
  updateEnvFile(plan.services || {});

  writeJournal({ allow_start: true });
  phase('restart_ctm');
  startCtm();
  const up = await waitForPort(Number(process.env.CTM_PORT || 3456), true, 60_000);
  if (!up) throw new Error('CTM did not become healthy after migration');

  phase('restart_memda');
  try { await requestJson(Number(process.env.CTM_PORT || 3456), '/api/start/memda', { method: 'POST', timeoutMs: 20_000 }); } catch {}

  rollbackNeeded = false;
  writeJournal({ state: 'completed', completed_at: new Date().toISOString() });
  stopHeartbeat('completed');
}

apply().catch(async (err) => {
  try {
    phase('error', { error: err.message });
    if (rollbackNeeded) {
      phase('rollback_env');
      rollbackEnv();
      writeJournal({ allow_start: true });
      phase('restart_ctm_after_rollback');
      startCtm();
    }
    writeJournal({ state: 'reverted', error: err.message, completed_at: new Date().toISOString() });
    stopHeartbeat('reverted');
  } catch (rollbackErr) {
    writeJournal({ state: 'failed', error: err.message, rollback_error: rollbackErr.message, completed_at: new Date().toISOString() });
    stopHeartbeat('failed');
  }
  process.exit(1);
});
