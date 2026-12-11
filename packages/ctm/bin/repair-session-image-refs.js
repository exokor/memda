#!/usr/bin/env node
'use strict';

process.env.CTM_PROCESS_ROLE = process.env.CTM_PROCESS_ROLE || 'ctm-session-image-ref-repair';

const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { repairSessionImageRefManifests } = require('../lib/session-image-ref-repair');

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] != null ? process.argv[index + 1] : fallback;
}

async function readCursor(filePath) {
  try {
    const state = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    return Number(state && state.version) === 1 ? String(state.afterManifest || '') : '';
  } catch {
    return '';
  }
}

async function writeCursor(filePath, afterManifest) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  const body = JSON.stringify({
    version: 1,
    afterManifest: String(afterManifest || ''),
    updatedAt: new Date().toISOString(),
  }) + '\n';
  await fs.promises.writeFile(tempPath, body, { mode: 0o600 });
  try {
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    try { await fs.promises.unlink(tempPath); } catch {}
    throw error;
  }
}

async function main() {
  const dbPath = String(arg('--db') || '').trim();
  if (!dbPath) throw new Error('--db is required');
  const maxManifests = Math.max(1, Number(arg('--max-manifests', '5000')) || 5000);
  const cursorFile = path.join(db.SESSION_IMAGES_DIR, '.secure-draft-ref-repair-v1.json');
  const afterManifest = await readCursor(cursorFile);
  const database = new Database(dbPath, { readonly: true, fileMustExist: true });
  let coreDatabase = database;
  try {
    let coreFlipped = false;
    try {
      const row = database.prepare('SELECT value FROM settings WHERE key = ?')
        .get('domain_routing_flip:core');
      coreFlipped = !!row && JSON.parse(row.value) === 'flipped';
    } catch {}
    const corePath = resolveDomainDbPath('core', dbPath, { flipped: coreFlipped });
    if (path.resolve(corePath) !== path.resolve(dbPath)) {
      coreDatabase = new Database(corePath, { readonly: true, fileMustExist: true });
    }
    const result = await repairSessionImageRefManifests({
      db: database,
      sourceDb: database,
      draftDb: coreDatabase,
      sessionImagesDir: db.SESSION_IMAGES_DIR,
      recordSessionImageRefs: data => db.recordSessionImageRefsOnHandle(coreDatabase, data),
      maxManifests,
      afterManifest,
    });
    if (result.hasMore) await writeCursor(cursorFile, result.nextCursor);
    else {
      try { await fs.promises.unlink(cursorFile); } catch (error) {
        if (error && error.code !== 'ENOENT') throw error;
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, ...result }) + '\n');
  } finally {
    if (coreDatabase !== database) {
      try { coreDatabase.close(); } catch {}
    }
    try { database.close(); } catch {}
  }
}

main()
  .catch((error) => {
    process.stderr.write((error && error.stack) || String(error));
    process.stderr.write('\n');
    process.exitCode = 1;
  });
