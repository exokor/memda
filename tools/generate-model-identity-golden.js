#!/usr/bin/env node
'use strict';

// Identity golden generator ("never SELECT
// key/header/CA columns"). Reads DISTINCT (provider_type, model_id) pairs
// off the live registry via `sqlite3 -readonly`, parses each with THIS
// package's grammar, and writes packages/agent/data/model-identity.golden.json.
// Never touches api_key_encrypted/custom_headers/ca_cert_pem or any other
// table -- ids and connector types only.
//
// Regenerate ONLY via: bash tools/regen-golden.sh model-identity (an
// isolated commit). Never hand-edit the output file.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { parseModelId } = require('../packages/agent/llm/model-id-grammar');
// The seam's home resolver (os.homedir()), never `process.env.HOME` — unset on Windows.
const { homeDir } = require('../packages/shared/platform/fs-path.js');

const LIVE_DB = process.env.MEMDA_LIVE_BRAIN_DB || path.join(homeDir(), '.memda/live-data/memda-brain.db');
const OUT_FILE = path.join(ROOT, 'packages/agent/data/model-identity.golden.json');

const QUERY = `select distinct p.type, r.model_id
  from model_registry r
  join model_providers p on p.id = r.provider_id
 where r.enabled = 1 and p.enabled = 1
 order by p.type, r.model_id`;

function loadDistinctIds() {
  const raw = execFileSync('sqlite3', ['-readonly', '-json', LIVE_DB, QUERY], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return raw.trim() ? JSON.parse(raw) : [];
}

// A `--db <path>` option opens ANY db file
// read-only via better-sqlite3 (no shelling to the sqlite3 CLI, so this
// works against a throwaway test fixture too) and folds every
// decided_by='user' correction into the golden shape as a positive
// (confirmed) or negative (rejected) record, alongside the plain grammar
// scan of that db's own registry. Still never selects
// api_key_encrypted/custom_headers/ca_cert_pem -- ids and connector types
// only, from model_registry/model_providers/model_identity_corrections.
// This script lives at repo-root/bin/, which has no node_modules of its
// own in this checkout -- better-sqlite3 is a memda dependency, so it is
// required by its resolved path inside packages/agent/node_modules rather than a
// bare specifier that would otherwise fail to resolve.
function _requireBetterSqlite3() {
  try { return require('better-sqlite3'); } catch { /* expected: legacy per-package layout */ }
  return require(path.join(ROOT, 'packages', 'agent', 'node_modules', 'better-sqlite3'));
}

function loadDistinctIdsFromDb(dbPath) {
  const Database = _requireBetterSqlite3();
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`
      select distinct p.type as type, r.model_id as model_id
        from model_registry r
        join model_providers p on p.id = r.provider_id
       where r.enabled = 1 and p.enabled = 1
       order by p.type, r.model_id
    `).all();
  } finally {
    db.close();
  }
}

function loadUserCorrectionsFromDb(dbPath) {
  const Database = _requireBetterSqlite3();
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tableExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='model_identity_corrections'`).get();
    if (!tableExists) return [];
    return db.prepare(`
      SELECT c.registry_id AS registry_id, c.to_identity_id AS to_identity_id, c.decision AS decision,
             r.model_id AS model_id, p.type AS provider_type
        FROM model_identity_corrections c
        JOIN model_registry r ON r.id = c.registry_id
        JOIN model_providers p ON p.id = r.provider_id
       WHERE c.decided_by = 'user'
       ORDER BY c.created_at
    `).all();
  } finally {
    db.close();
  }
}

// `--db <path> --suggest-makers` prints, as JSON on
// stdout, the makers that CONFIRMED map rows name and the makers file does not
// list, each with a row count and up to 3 example model ids. It opens the db
// read-only and writes no file: a person reviews the output and edits
// packages/agent/data/model-makers.json by hand.
function suggestMakersFromDb(dbPath) {
  const { loadMakers } = require('../packages/agent/llm/model-makers');
  const known = loadMakers().slugs;
  const Database = _requireBetterSqlite3();
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`
      SELECT i.maker AS maker, r.model_id AS model_id
        FROM model_identity_map m
        JOIN model_identity i ON i.identity_id = m.identity_id
        JOIN model_registry r ON r.id = m.registry_id
       WHERE m.status = 'confirmed' AND i.maker IS NOT NULL AND i.maker != '' AND i.maker != 'unknown'
       ORDER BY i.maker, r.model_id
    `).all();
    const byMaker = new Map();
    for (const { maker, model_id: modelId } of rows) {
      if (known.has(maker)) continue;
      const entry = byMaker.get(maker) || { maker, rows: 0, examples: [] };
      entry.rows += 1;
      if (entry.examples.length < 3 && !entry.examples.includes(modelId)) entry.examples.push(modelId);
      byMaker.set(maker, entry);
    }
    return [...byMaker.values()];
  } finally {
    db.close();
  }
}

function parseArgs(argv) {
  const args = { db: null, out: OUT_FILE, suggestMakers: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--suggest-makers') args.suggestMakers = true;
    else if (argv[i] === '--db' && argv[i + 1]) { args.db = argv[i + 1]; i += 1; }
    else if (argv[i] === '--out' && argv[i + 1]) { args.out = argv[i + 1]; i += 1; }
  }
  return args;
}

function main() {
  const { db: dbPath, out: outFile, suggestMakers } = parseArgs(process.argv.slice(2));
  if (suggestMakers) {
    if (!dbPath) { console.error('--suggest-makers needs --db <path>'); process.exit(2); }
    console.log(JSON.stringify({ suggested_makers: suggestMakersFromDb(dbPath) }, null, 2));
    return;
  }
  const rows = dbPath ? loadDistinctIdsFromDb(dbPath) : loadDistinctIds();
  const records = rows.map(({ type, model_id: modelId }) => {
    const parsed = parseModelId(modelId, { providerType: type });
    return {
      provider_type: type,
      model_id: modelId,
      identity_id: parsed.identity.id,
      maker: parsed.identity.maker,
      family: parsed.identity.family,
      version: parsed.identity.version,
      tier: parsed.identity.tier,
      variant: parsed.variant,
      revision: parsed.revision,
      region: parsed.region,
      packaging: parsed.packaging,
      grammar: parsed.grammar,
      confidence: parsed.confidence,
    };
  });

  const total = records.length;
  const highConfidence = records.filter((r) => r.confidence >= 0.9).length;
  const modalRows = records.filter((r) => r.provider_type === 'modal');
  const modalLowConfidence = modalRows.filter((r) => r.confidence <= 0.6).length;

  const golden = {
    generated_at: new Date().toISOString(),
    total_ids: total,
    coverage_floor: total ? highConfidence / total : 0,
    modal_rows: modalRows.length,
    modal_rows_le_0_6: modalLowConfidence,
    records,
  };

  if (dbPath) {
    const corrections = loadUserCorrectionsFromDb(dbPath);
    golden.corrections = corrections.map((c) => ({
      registry_id: c.registry_id,
      provider_type: c.provider_type,
      model_id: c.model_id,
      identity_id: c.to_identity_id,
      decision: c.decision, // 'confirmed' (positive) | 'rejected' (negative)
      polarity: c.decision === 'confirmed' ? 'positive' : 'negative',
    }));
  }

  fs.writeFileSync(outFile, `${JSON.stringify(golden, null, 2)}\n`);
  console.log(`[generate-model-identity-golden] wrote ${outFile}: ${total} ids, coverage_floor=${golden.coverage_floor.toFixed(4)}, modal_rows=${modalRows.length} (le_0_6=${modalLowConfidence})${dbPath ? `, corrections=${golden.corrections.length}` : ''}`);
}

main();
