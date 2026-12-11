'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const Database = require('better-sqlite3');

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function tableInventory(db) {
  const tables = db.prepare(`
    SELECT name, type, sql
    FROM sqlite_master
    WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'
    ORDER BY type, name
  `).all();
  const rowCounts = {};
  for (const item of tables) {
    if (item.type !== 'table' || /^\w+_fts(?:_|$)/.test(item.name) || /VIRTUAL TABLE/i.test(item.sql || '')) continue;
    try { rowCounts[item.name] = db.prepare(`SELECT count(*) AS count FROM ${quoteIdentifier(item.name)}`).get().count; }
    catch {}
  }
  let plannerStats = [];
  try { plannerStats = db.prepare('SELECT tbl, idx, stat FROM sqlite_stat1 ORDER BY tbl, idx').all(); } catch {}
  return {
    schema: tables.map((item) => ({ name: item.name, type: item.type, sql: item.sql || null })),
    row_counts: rowCounts,
    sqlite_stat1: plannerStats,
  };
}

function scrubFixture(db) {
  const sensitiveColumn = /^(?:content|body|text|email|phone|address|api_key|api_key_encrypted|token|secret|properties|metadata|payload|input|output|summary|description)$/i;
  const tables = db.prepare(`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
  `).all().filter((table) => !/VIRTUAL TABLE/i.test(table.sql || ''));
  let columnsScrubbed = 0;
  let rowsTouched = 0;
  db.pragma('foreign_keys = OFF');
  const transaction = db.transaction(() => {
    for (const table of tables) {
      const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table.name)})`).all();
      for (const column of columns) {
        if (!sensitiveColumn.test(column.name)) continue;
        const tableName = quoteIdentifier(table.name);
        const columnName = quoteIdentifier(column.name);
        const result = db.prepare(`
          UPDATE ${tableName}
          SET ${columnName} = CASE
            WHEN typeof(${columnName}) = 'blob' THEN zeroblob(MIN(length(${columnName}), 32))
            ELSE '[scrubbed:' || length(${columnName}) || ']'
          END
          WHERE ${columnName} IS NOT NULL
        `).run();
        columnsScrubbed += 1;
        rowsTouched += result.changes;
      }
    }
  });
  transaction();
  db.pragma('foreign_keys = ON');
  return { columns_scrubbed: columnsScrubbed, rows_touched: rowsTouched };
}

async function createPerformanceFixture(options = {}) {
  const sourceDbPath = path.resolve(String(options.sourceDbPath || ''));
  const targetDir = path.resolve(String(options.targetDir || ''));
  if (!options.sourceDbPath || !options.targetDir) throw new Error('sourceDbPath and targetDir are required');
  const targetDbPath = path.join(targetDir, 'memda-brain.db');
  if (sourceDbPath === targetDbPath) throw new Error('Performance fixture target must differ from source');
  await fsp.mkdir(targetDir, { recursive: true });
  await fsp.rm(targetDbPath, { force: true });

  const source = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
  try { await source.backup(targetDbPath); }
  finally { source.close(); }

  const fixture = new Database(targetDbPath);
  let scrub = { columns_scrubbed: 0, rows_touched: 0 };
  try {
    if (options.scrub === true) scrub = scrubFixture(fixture);
    fixture.pragma('optimize=0x10002');
    const inventory = tableInventory(fixture);
    const sourceStat = await fsp.stat(sourceDbPath);
    const targetStat = await fsp.stat(targetDbPath);
    const manifest = {
      schema_version: 1,
      created_at: new Date().toISOString(),
      source_file: path.basename(sourceDbPath),
      source_bytes: sourceStat.size,
      fixture_file: path.basename(targetDbPath),
      fixture_bytes: targetStat.size,
      scrubbed: options.scrub === true,
      scrub,
      ...inventory,
    };
    await fsp.writeFile(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return { targetDbPath, manifestPath: path.join(targetDir, 'manifest.json'), manifest };
  } finally {
    fixture.close();
  }
}

module.exports = { createPerformanceFixture, scrubFixture, tableInventory };
