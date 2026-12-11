'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

const Database = require('better-sqlite3');
const { BASE_RESIDENT_TABLES } = require('./db-domains');
const { resolveDomainDbPath } = require('./domain-db-paths');
const {
  checkDomainFileOwnership,
  readDomainRoutingFlags,
} = require('./domain-split-boot-assertion');
const {
  listFlippedDomains,
  readClassificationBlocks,
} = require('./domain-split-migration');

const DOMAINS = Object.freeze(['core', 'telemetry']);

function quoteIdentifier(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function openReadonly(file) {
  return new Database(file, { readonly: true, fileMustExist: true });
}

function closeQuietly(handle) {
  try {
    handle.close();
    return true;
  } catch {
    return false;
  }
}

async function fileExists(file) {
  try {
    await fs.promises.access(file);
    return true;
  } catch {
    return false;
  }
}

function phaseForDomain(baseDb, domain) {
  try {
    return baseDb.prepare(
      'SELECT phase FROM ctm_domain_split_state WHERE domain=?',
    ).get(domain)?.phase || null;
  } catch {
    return null;
  }
}

function persistedBackupDir(baseDb) {
  try {
    const row = baseDb.prepare(
      "SELECT value FROM settings WHERE key='backup_dir'",
    ).get();
    if (!row?.value) return '';
    try {
      const parsed = JSON.parse(row.value);
      return typeof parsed === 'string' ? parsed.trim() : '';
    } catch {
      return String(row.value).trim();
    }
  } catch {
    return '';
  }
}

function siblingStrays(siblingDb) {
  if (!siblingDb) return [];
  const live = new Set(
    siblingDb.prepare(
      "SELECT name FROM sqlite_master WHERE type='table'",
    ).all().map((row) => row.name),
  );
  const out = [];
  for (const table of Array.from(BASE_RESIDENT_TABLES).sort()) {
    if (!live.has(table)) continue;
    let rows = null;
    let error = null;
    try {
      rows = Number(
        siblingDb.prepare(
          `SELECT COUNT(*) AS count FROM ${quoteIdentifier(table)}`,
        ).get().count,
      );
    } catch (countError) {
      error = countError.message;
    }
    out.push({ table, rows, ...(error ? { error } : {}) });
  }
  return out;
}

function backupMemberCandidates(baseName, domain) {
  const stem = `${domain}-${String(baseName).replace(/^task-manager-/, '')}`;
  return Array.from(new Set([
    stem,
    stem.replace(/\.db$/, '.db.gz'),
    stem.replace(/\.db\.gz$/, '.db'),
  ]));
}

async function newestBaseBackup(backupDir) {
  let names;
  try {
    names = await fs.promises.readdir(backupDir);
  } catch {
    return null;
  }
  const candidates = [];
  for (const name of names) {
    if (!/^task-manager-.+\.db(?:\.gz)?$/i.test(name)) continue;
    const file = path.join(backupDir, name);
    try {
      const stat = await fs.promises.stat(file);
      if (stat.isFile()) candidates.push({ name, path: file, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return candidates[0] || null;
}

async function withReadableSqlite(file, fn) {
  if (!file.endsWith('.gz')) {
    const db = openReadonly(file);
    try { return fn(db); } finally { db.close(); }
  }
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-health-backup-'));
  const tempFile = path.join(tempDir, 'task-manager.db');
  try {
    await pipeline(
      fs.createReadStream(file),
      zlib.createGunzip(),
      fs.createWriteStream(tempFile, { mode: 0o600 }),
    );
    const db = openReadonly(tempFile);
    try { return fn(db); } finally { db.close(); }
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

async function inspectNewestBackupSet(backupDir) {
  const newest = await newestBaseBackup(backupDir);
  if (!newest) {
    return {
      found: false,
      complete: null,
      requiredDomains: [],
      presentDomains: [],
      missingDomains: [],
    };
  }
  let requiredDomains;
  try {
    requiredDomains = await withReadableSqlite(
      newest.path,
      (db) => listFlippedDomains(db),
    );
  } catch (error) {
    return {
      found: true,
      base: newest.name,
      complete: false,
      requiredDomains: [],
      presentDomains: [],
      missingDomains: [],
      error: error.message,
    };
  }
  const presentDomains = [];
  for (const domain of requiredDomains) {
    const checks = await Promise.all(
      backupMemberCandidates(newest.name, domain)
        .map((name) => fileExists(path.join(backupDir, name))),
    );
    const present = checks.some(Boolean);
    if (present) presentDomains.push(domain);
  }
  const missingDomains = requiredDomains.filter(
    (domain) => !presentDomains.includes(domain),
  );
  return {
    found: true,
    base: newest.name,
    complete: missingDomains.length === 0,
    requiredDomains,
    presentDomains,
    missingDomains,
  };
}

async function checkDomainSplitHealth({ dbPath, backupDir } = {}) {
  if (!dbPath) throw new Error('domain-split-health: dbPath is required');
  const resolvedDbPath = path.resolve(dbPath);
  const baseDb = openReadonly(resolvedDbPath);
  const siblingHandles = {};
  try {
    const resolvedBackupDir = path.resolve(
      persistedBackupDir(baseDb)
        || backupDir
        || path.join(path.dirname(resolvedDbPath), 'backups'),
    );
    const domains = {};
    for (const domain of DOMAINS) {
      const siblingPath = resolveDomainDbPath(domain, resolvedDbPath, {
        splitEnabled: true,
        flipped: true,
      });
      let siblingDb = null;
      if (await fileExists(siblingPath)) {
        siblingDb = openReadonly(siblingPath);
        siblingHandles[domain] = siblingDb;
      }
      const strayTables = siblingStrays(siblingDb);
      domains[domain] = {
        phase: phaseForDomain(baseDb, domain),
        file: siblingPath,
        fileExists: !!siblingDb,
        strayTables,
        strayRows: strayTables.reduce(
          (sum, item) => sum + (Number.isFinite(item.rows) ? item.rows : 0),
          0,
        ),
      };
    }
    const routingFlags = readDomainRoutingFlags(baseDb);
    const gate4 = checkDomainFileOwnership({
      firehose: baseDb,
      core: siblingHandles.core || null,
      telemetry: siblingHandles.telemetry || null,
      routingFlags,
    });
    const classificationBlocks = readClassificationBlocks(baseDb);
    for (const [domain, block] of Object.entries(classificationBlocks)) {
      if (domains[domain]) domains[domain].classificationBlock = block;
    }
    const backup = await inspectNewestBackupSet(resolvedBackupDir);
    const strayRows = Object.values(domains)
      .reduce((sum, domain) => sum + domain.strayRows, 0);
    return {
      ok: gate4.ok
        && strayRows === 0
        && Object.keys(classificationBlocks).length === 0
        && backup.complete !== false,
      dbPath: resolvedDbPath,
      backupDir: resolvedBackupDir,
      domains,
      strayRows,
      gate4,
      classificationBlocks,
      backup,
    };
  } finally {
    for (const handle of Object.values(siblingHandles)) {
      closeQuietly(handle);
    }
    baseDb.close();
  }
}

module.exports = {
  backupMemberCandidates,
  checkDomainSplitHealth,
  inspectNewestBackupSet,
  newestBaseBackup,
};
