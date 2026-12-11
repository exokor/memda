'use strict';

// Static class guard: createTables() must never index a column that only a
// migration ALTERs into place (`SqliteError: no such column: occurred_at_ms`).
//
// initDb() runs brain/schema.js createTables() on EVERY non-fresh boot BEFORE
// ensureSchema() applies the migration ladder. CREATE TABLE IF NOT EXISTS is a
// no-op on an existing table, so on an older brain a column that a migration
// ALTERs onto a pre-existing table is still missing when createTables() runs —
// and an unguarded baseline `CREATE INDEX ... ON t(col)` naming it throws.
// Such indexes belong in createTables()'s column-guarded `[table, column, sql]`
// list (gated by `_columnExists`), never in the plain `db.exec` DDL.
//
// "Columns a migration adds" comes from data: SCHEMA_INVARIANTS (the factory's
// own export) narrowed to the pairs the migration code ALTERs onto an existing
// table, plus every other ALTER-added pair the same scan finds. A pair whose
// table is CREATEd by the migration itself (e.g. inbox_items.id) is safe: the
// baseline CREATE TABLE IF NOT EXISTS creates it with the column.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createMigrationsModule = require('../brain/migrations.js');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const SCHEMA_PATH = path.join(MEMDA_ROOT, 'brain', 'schema.js');
const MIGRATIONS_PATH = path.join(MEMDA_ROOT, 'brain', 'migrations.js');

function noop() {}

function schemaInvariants() {
  return createMigrationsModule({
    backfillChatMessageParents: noop,
    backfillDefaultBenchmarkProvidersForDb: noop,
    backfillOllamaCodingModelCapabilitiesForDb: noop,
    detectRuleHostHygiene: () => null,
    pruneUnsupportedCloudModelRegistryRowsForDb: noop,
    sweepModelRegistryAnomalies: noop,
    ensureMemorySourceUniqueIndex: noop,
  }).SCHEMA_INVARIANTS;
}

// Index of the brace that closes the block opened at `openIdx`, skipping
// string/template/comment contents so braces inside SQL or comments don't count.
function matchBrace(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (ch === '/' && next === '*') { i = src.indexOf('*/', i + 2) + 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      for (i += 1; i < src.length && src[i] !== ch; i++) if (src[i] === '\\') i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error(`unbalanced brace from offset ${openIdx}`);
}

function functionBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name}( not found`);
  const open = src.indexOf('{', src.indexOf(')', start));
  return src.slice(open, matchBrace(src, open) + 1);
}

// The SQL of every `db.exec(` template/string literal in createTables(). The
// guarded `[table, column, sql]` list uses `db.prepare(sql)`, so it is excluded.
function baselineExecSql(schemaSrc) {
  const body = functionBody(schemaSrc, 'createTables');
  const sql = [];
  const re = /\bdb\.exec\(\s*(`|'|")/g;
  let m;
  while ((m = re.exec(body))) {
    const quote = m[1];
    const startIdx = m.index + m[0].length;
    let i = startIdx;
    for (; i < body.length && body[i] !== quote; i++) if (body[i] === '\\') i += 1;
    sql.push(body.slice(startIdx, i));
  }
  return sql;
}

function stripSqlComments(sql) {
  return sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

// Every (table, column) named by a CREATE [UNIQUE] INDEX in the given SQL.
function indexedColumns(sqlChunks) {
  const out = [];
  const re = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s+ON\s+(\w+)\s*\(([^)]*)\)/gi;
  for (const chunk of sqlChunks) {
    const sql = stripSqlComments(chunk);
    let m;
    while ((m = re.exec(sql))) {
      const [, indexName, table, colList] = m;
      for (const part of colList.split(',')) {
        const column = part.trim().split(/\s+/)[0].replace(/["`[\]]/g, '');
        if (/^\w+$/.test(column)) out.push({ indexName, table, column });
      }
    }
  }
  return out;
}

// migrations.js plus every in-repo module it requires (the helpers a migration
// step calls, e.g. ./model-usage-schema, ../conversation/prompt-purge).
function migrationSources() {
  const migrationsSrc = fs.readFileSync(MIGRATIONS_PATH, 'utf8');
  const files = new Set([MIGRATIONS_PATH]);
  const re = /require\(\s*'((?:\.{1,2}\/|@memda\/)[^']+)'\s*\)/g;
  let m;
  while ((m = re.exec(migrationsSrc))) {
    // Resolve like Node does for a relative specifier (file, file.js, dir/index.js)
    // without calling require.resolve on a computed path.
    // A workspace package name (@memda/shared/x) maps to packages/shared/x.
    const base = m[1].startsWith('@memda/')
      ? path.resolve(__dirname, '..', '..', m[1].slice('@memda/'.length))
      : path.resolve(path.dirname(MIGRATIONS_PATH), m[1]);
    const resolved = [base, `${base}.js`, path.join(base, 'index.js')]
      .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
    if (!resolved) throw new Error(`migrations.js requires ${m[1]} which does not resolve to a file`);
    files.add(resolved);
  }
  return [...files].map((file) => ({ file, src: fs.readFileSync(file, 'utf8') }));
}

// Every (table, column) the migration code ALTERs onto an existing table, in the
// shapes the ladder and its helpers actually use:
//   ALTER TABLE t ADD COLUMN c                          literal statement
//   addCol('t', 'c', ...) / addColumn('t', 'c ...')     3-arg / definition helpers
//   addColumns('t', [['c', 'TYPE'], ...])               tuple-list helper
//   for (const definition of ['c TYPE', ...]) addColumn('t', definition)
//   ALTER TABLE t ADD COLUMN ${column} with a literal table, fed by either
//     a preceding `for (const [column, type] of [['c', 'TYPE'], ...])` loop or
//     2-arg `addCol('c', 'TYPE')` calls later in the same ladder step (migration 51)
const SQL_TYPE = /^(?:TEXT|INTEGER|REAL|BLOB|NUMERIC)\b/i;
function tuplesIn(text) {
  const out = [];
  const re = /\[\s*'(\w+)'\s*,\s*'([^']*)'\s*\]/g;
  let m;
  while ((m = re.exec(text))) if (SQL_TYPE.test(m[2])) out.push(m[1]);
  return out;
}

function alterAddedPairs() {
  const pairs = new Set();
  const add = (t, c) => pairs.add(`${t}.${c}`);
  for (const { src } of migrationSources()) {
    let m;
    const literal = /ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/gi;
    while ((m = literal.exec(src))) add(m[1], m[2]);
    const helper3 = /\b(?:addCol|addColumn|ensureColumn)\(\s*'(\w+)'\s*,\s*'(\w+)/g;
    while ((m = helper3.exec(src))) add(m[1], m[2]);
    const tupleHelper = /\b\w+\(\s*'(\w+)'\s*,\s*(\[\s*\[[\s\S]{0,4000}?\]\s*\])\s*\)/g;
    while ((m = tupleHelper.exec(src))) for (const column of tuplesIn(m[2])) add(m[1], column);
    const loop = /for\s*\(\s*const\s+(\w+)\s+of\s+\[([\s\S]{0,4000}?)\]\s*\)\s*\w+\(\s*'(\w+)'\s*,\s*\1\s*\)/g;
    while ((m = loop.exec(src))) {
      const defs = m[2].match(/(['"])(?:(?!\1).)*\1/g) || [];
      for (const def of defs) add(m[3], def.slice(1, -1).trim().split(/\s+/)[0]);
    }
    const fixed = /ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+\$\{/g;
    while ((m = fixed.exec(src))) {
      const table = m[1];
      const forIdx = src.lastIndexOf('for (', m.index);
      if (forIdx >= 0 && m.index - forIdx < 3000) {
        for (const column of tuplesIn(src.slice(forIdx, m.index))) add(table, column);
      }
      const stepEnd = src.indexOf('\n  },', m.index);
      const step = src.slice(m.index, stepEnd < 0 ? undefined : stepEnd);
      const twoArg = /\baddCol\(\s*'(\w+)'\s*,\s*'[^']*'\s*\)/g;
      let k;
      while ((k = twoArg.exec(step))) add(table, k[1]);
    }
  }
  return pairs;
}

// The dangerous set. Every SCHEMA_INVARIANTS pair is classified by the scan
// (ALTERed onto an existing table => dangerous; created with its table => safe),
// and ALTER-added columns with no invariant row are just as dangerous, so the
// guard uses the whole scanned set.
function dangerousPairs() {
  const altered = alterAddedPairs();
  const fromInvariants = new Set(schemaInvariants()
    .map((inv) => `${inv.table}.${inv.column}`)
    .filter((pair) => altered.has(pair)));
  return { altered, fromInvariants };
}

function baselineOffenders() {
  const { altered } = dangerousPairs();
  return indexedColumns(baselineExecSql(fs.readFileSync(SCHEMA_PATH, 'utf8')))
    .filter((ix) => altered.has(`${ix.table}.${ix.column}`))
    .map((ix) => `${ix.indexName} ON ${ix.table}(${ix.column})`);
}

describe('brain baseline createTables() DDL never indexes a migration-ALTERed column', () => {
  it('derives a non-trivial dangerous set from SCHEMA_INVARIANTS + migration code', () => {
    const { fromInvariants } = dangerousPairs();
    // Anchors the scan against regressions in the detector itself: the column
    // whose unguarded baseline index broke boot, plus one per helper shape.
    for (const pair of [
      'memories.occurred_at_ms', // literal ALTER in a helper (migration 89)
      'memories.trigger_hint', // literal ALTER in the ladder (migration 43)
      'skills.archived_at', // fixed-table 2-arg addCol (migration 51)
      'eval_benchmark_runs.harness_id', // 3-arg addCol (migration 53)
      'conversation_events.generation', // definition loop (migration 52)
      'model_usage_ledger.raw_usage_json', // tuple loop in ./model-usage-schema (migration 70)
      'usage_observations.accounting_metadata_json', // tuple loop in packages/shared/usage-store (migration 71)
      'memories.extraction_attempts', // literal ALTER in memory/conversation-projection-v2 (migration 78)
    ]) {
      assert.ok(fromInvariants.has(pair), `detector lost ${pair}; dangerous set = ${[...fromInvariants].sort().join(', ')}`);
    }
    // Tables a migration CREATEs are not dangerous.
    for (const safe of ['inbox_items.id', 'jobs.next_run_at_ms', 'mcp_tool_usage.day']) {
      assert.equal(fromInvariants.has(safe), false, `${safe} is created with its table, not ALTERed`);
    }
  });

  it('finds the baseline indexes it is guarding', () => {
    const indexes = indexedColumns(baselineExecSql(fs.readFileSync(SCHEMA_PATH, 'utf8')));
    assert.ok(indexes.length > 50, `expected the baseline DDL's indexes, found ${indexes.length}`);
    assert.ok(indexes.some((ix) => ix.table === 'memories'), 'expected baseline indexes on memories');
  });

  it('no unguarded baseline index names a column a migration ALTERs onto an existing table', () => {
    assert.deepEqual(baselineOffenders(), [],
      'these baseline createTables() indexes name a column that an older brain lacks until a '
      + 'migration ALTERs it on; initDb() runs createTables() before ensureSchema(), so they throw '
      + '"no such column" on boot. Move each into the column-guarded [table, column, sql] list.');
  });
});
