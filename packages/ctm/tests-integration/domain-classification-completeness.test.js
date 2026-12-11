'use strict';

// The completeness
// regression the domain-split design's "Done when" line calls for — "a test
// enumerates sqlite_master on a fresh flipped install and asserts every table
// is classified." Complements tests/domain-tagging-gate.test.js's Gate 2a /
// Gate 2a-full, which are STATIC (regex over CREATE TABLE statements in the
// known SCHEMA_SOURCE_FILES list). This test is RUNTIME: it drives a real
// db.initDb() over an isolated temp dir and reads back whatever tables
// ACTUALLY EXIST in sqlite_master, across however many physical files the
// ambient CTM_DB_DOMAIN_SPLIT setting produces. That catches anything the
// static scan can't see by construction — most notably a table whose CREATE
// TABLE lives somewhere Gate 2a-full doesn't scan.
//
// Never a bare db.initDb() (project CLAUDE.md hard rule) — always this
// isolated temp path, closed and removed in `finally`. Never sets
// process.env at module top level — only inside the test body, restored in
// `finally`. Deliberately does NOT force CTM_DB_DOMAIN_SPLIT itself; it reads
// whatever the ambient environment has, so running this file twice — once
// unset, once with CTM_DB_DOMAIN_SPLIT=1 — exercises two different physical
// layouts with the same assertion:
//   - unset (default OFF today): one file, task-manager.db.
//   - =1: db.initDb() on a genuinely empty dir enrolls AND fast-forward-flips
//     immediately (0 rows to copy on a fresh install), so core.db
//     and telemetry.db both exist beside task-manager.db, and the base file
//     also carries the `_retired_split__*` rename-at-flip artifacts (excluded
//     below, not ignored blindly — see isExemptTable).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { isKnownTable } = require('../lib/db-domains');
const { isDomainSplitEnabled, resolveAllDomainDbPaths } = require('../lib/domain-db-paths');
const tempDb = require('../tests/helpers/temp-db');

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db.js')];
  return require('../db.js');
}

function tableNames(dbPath) {
  const d = new Database(dbPath, { readonly: true });
  try {
    return d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  } finally {
    d.close();
  }
}

// Every pattern of table name this test is allowed to see WITHOUT requiring a
// lib/db-domains.js TABLE_DOMAINS entry, and why. Nothing is skipped by a bare
// regex alone — each branch below still requires the underlying table it's
// exempting be independently classified, so a genuinely unclassified table
// that happens to match one of these shapes still fails loudly.
const SQLITE_INTERNAL_RE = /^sqlite_/; // SQLite's own bookkeeping (sqlite_sequence for
// AUTOINCREMENT, sqlite_stat1/2/3/4 if ANALYZE ever runs) — not application schema,
// outside db-domains.js's remit entirely.
const RETIRED_SPLIT_RE = /^_retired_split__(.+)$/; // lib/domain-split-migration.js's
// flipDomain(): the just-flipped table's OLD in-base copy is renamed to this prefix
// rather than dropped, reclaimed later after the grace window. Same
// underlying table, already classified under its un-prefixed name — require THAT.
const FTS_SHADOW_RE = /^(.+)_(data|idx|docsize|config|content)$/; // FTS5's own shadow
// storage for a virtual table already covered by TABLE_DOMAINS under its bare `<fts>`
// name (design's FTS co-location rule / Gate 2b) — require the bare name classified.

function isExemptTable(name) {
  if (SQLITE_INTERNAL_RE.test(name)) return true;
  const retired = RETIRED_SPLIT_RE.exec(name);
  // The renamed table can itself be an FTS shadow name (e.g.
  // `_retired_split__prompts_fts_config`), so re-check the stripped name
  // through BOTH this function and isKnownTable rather than isKnownTable alone.
  if (retired) return isKnownTable(retired[1]) || isExemptTable(retired[1]);
  const shadow = FTS_SHADOW_RE.exec(name);
  if (shadow) return isKnownTable(shadow[1]);
  return false;
}

test('every table physically present after a fresh initDb() is classified in TABLE_DOMAINS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-completeness-'));
  const base = path.join(dir, "task-manager.db");
  const previousDataDir = process.env.CTM_DATA_DIR;
  let dbModule;
  try {
    dbModule = freshDb(dir);
    tempDb.cloneDb(path.dirname(base), { name: path.basename(base), dbModule: dbModule });

    const allNames = new Set(tableNames(base));
    if (isDomainSplitEnabled()) {
      const paths = resolveAllDomainDbPaths(base);
      for (const domain of ['core', 'telemetry']) {
        const p = paths[domain];
        if (p !== base && fs.existsSync(p)) {
          for (const name of tableNames(p)) allNames.add(name);
        }
      }
    }

    // Sanity floor so a broken fixture (e.g. initDb() silently no-op'ing) fails
    // loudly here instead of this test passing vacuously with zero tables.
    assert.ok(allNames.size > 50, `sanity: expected a real schema, found only ${allNames.size} table(s)`);

    const unclassified = [...allNames]
      .filter((name) => !isExemptTable(name) && !isKnownTable(name))
      .sort();
    assert.deepStrictEqual(
      unclassified,
      [],
      `table(s) physically created but missing from TABLE_DOMAINS (see lib/db-domains.js): ${unclassified.join(', ')}`
    );
  } finally {
    try { dbModule && dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* ignore */ }
    delete require.cache[require.resolve('../db.js')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
