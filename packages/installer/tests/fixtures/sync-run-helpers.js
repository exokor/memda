'use strict';

// Shared helpers for the two `migrate --sync` run test files (migrate-sync-run.test.js and
// migrate-sync-run-races.test.js). Nothing here is a test itself.
//
// The synthetic home is built ONCE per file and copied per test: the build is ~0.4 s and the copy
// ~5 ms, and each file has to stay well inside the unit tier's per-file budget. Nothing in the
// fixture bakes an absolute path into a file it writes (every content is `synthetic <name>\n`), so a
// copy with re-based path names is the same home; each test still gets its own private tree under
// os.tmpdir().

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { CURRENT, LEGACY } = require('../../lib/brand');
const { buildRealShapedHome, BRAIN_DB_FILE } = require('./synthetic-home');
const { tmpDir } = require('../helpers');

/** Build the shared template home once per file (call from `test.before`). */
function buildTemplate() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-template-'));
  return { root, home: buildRealShapedHome({ base: root }) };
}

/** Remove the shared template home (call from `test.after`). */
function removeTemplate(template) {
  if (template && template.root) fs.rmSync(template.root, { recursive: true, force: true });
}

/** A private copy of the shared fixture home, with the builder's own path names re-based onto it. */
function copyHome(template, t, prefix) {
  const root = tmpDir(t, prefix);
  fs.cpSync(template.home.base, root, { recursive: true });
  const srcRoot = path.join(root, 'owner', LEGACY.homeDirName);
  return {
    base: root,
    fromHome: path.join(root, 'owner'),
    toHome: path.join(root, 'machine'),
    srcRoot,
    dataDir: path.join(srcRoot, 'data'),
    targetRoot: path.join(root, 'machine', CURRENT.homeDirName),
    legacySource: path.join(root, 'legacy-src'),
  };
}

/** Leave the fixture database WAL-mode with no sidecar: the state the immutable read is attempted on. */
function toWalNoSidecar(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  } finally {
    db.close();
  }
  assert.equal(fs.existsSync(`${file}-wal`), false, 'a clean close leaves no sidecar');
}

/** The brain's own row counts: what the snapshot of the brain must reproduce. */
function brainCounts(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      memories: db.prepare('SELECT count(*) AS n FROM memories').get().n,
      checkpoints: db.prepare('SELECT count(*) AS n FROM coding_checkpoints').get().n,
    };
  } finally {
    db.close();
  }
}

// A classed DB (core.db, `ctm_sessions.cwd` is a `path` column in column-classes.json) so the staged
// target's path cells can be read back and proven to name the injected HOME, never the stage dir.
function writeCoreDb(dataDir, rows) {
  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id INTEGER PRIMARY KEY, cwd TEXT, project_path TEXT, title TEXT, provider TEXT)');
    db.exec('DELETE FROM ctm_sessions');
    const ins = db.prepare('INSERT INTO ctm_sessions (id, cwd, project_path, title, provider) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.id, r.cwd, r.cwd, r.title, 'example');
  } finally {
    db.close();
  }
}

function readCore(pathToDb) {
  const db = new DatabaseSync(pathToDb, { readOnly: true });
  try {
    return db.prepare('SELECT id, cwd, title FROM ctm_sessions ORDER BY id').all().map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

function walk(root) {
  const out = [];
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      out.push(p);
      if (e.isDirectory()) visit(p);
    }
  };
  visit(root);
  return out.sort();
}

/** Every copy a run made OUT OF the source home's data dir, grouped by the staging child it landed in. */
function sourceCopies(f, stage, copies) {
  const byStage = {};
  for (const c of copies) {
    if (!c.src.startsWith(`${f.dataDir}${path.sep}`)) continue;
    const child = path.relative(path.join(stage, 'work'), c.dest).split(path.sep)[0];
    (byStage[child] = byStage[child] || []).push(c.src);
  }
  return byStage;
}

function syncOpts(f, stage, extra = {}) {
  return {
    verb: 'sync',
    from: f.srcRoot,
    stage,
    homedir: f.toHome,
    platform: 'linux',
    sandbox: true,
    log: () => {},
    // No free-space floor for the ordinary tests: they must not depend on how full the host disk is
    // (the default is 150 GiB; the low-disk test injects its own floor and statfs).
    minFreeGb: 0,
    ...extra,
  };
}

function planEntry(src, dst, action, name) {
  return { name: name || path.basename(src), src, dst, action, area: 'home' };
}

module.exports = {
  buildTemplate,
  removeTemplate,
  copyHome,
  toWalNoSidecar,
  brainCounts,
  writeCoreDb,
  readCore,
  walk,
  sourceCopies,
  syncOpts,
  planEntry,
  BRAIN_DB_FILE,
  CURRENT,
  LEGACY,
};
