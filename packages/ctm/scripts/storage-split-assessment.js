#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { buildStorageSplitAssessment } = require('../lib/storage-split-assessment');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--confirm-refresh-copy') out.confirmRefreshCopy = true;
    else if (arg.startsWith('--')) out[arg.slice(2)] = argv[++i];
  }
  return out;
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function resourceFaults() {
  const usage = process.resourceUsage();
  return {
    minor: Number(usage.minorPageFault) || 0,
    major: Number(usage.majorPageFault) || 0,
  };
}

function measureTableProbe(db, table, samples = 5) {
  const durations = [];
  const before = resourceFaults();
  const statement = db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`);
  for (let i = 0; i < samples; i += 1) {
    const started = process.hrtime.bigint();
    statement.get();
    durations.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  const after = resourceFaults();
  return {
    table,
    samples,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    minorPageFaults: Math.max(0, after.minor - before.minor),
    majorPageFaults: Math.max(0, after.major - before.major),
  };
}

function readJson(file) {
  return file ? JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) : {};
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.db || !args.confirmRefreshCopy) {
    throw new Error('Usage: storage-split-assessment --db <refresh-copy.db> --confirm-refresh-copy [--replay metrics.json] [--prototype metrics.json] [--out report.json]');
  }
  const dbPath = path.resolve(args.db);
  const replay = readJson(args.replay);
  const prototype = readJson(args.prototype);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    const objects = db.prepare(`
      SELECT name, SUM(pgsize) AS bytes, COUNT(*) AS pages
      FROM dbstat
      GROUP BY name
      ORDER BY bytes DESC
    `).all();
    const tables = db.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
      LIMIT 250
    `).all().map((row) => row.name);
    const latencyByTable = [];
    const pageFaultsByOp = [];
    for (const table of tables) {
      try {
        const measured = measureTableProbe(db, table);
        latencyByTable.push({ table, samples: measured.samples, p50Ms: measured.p50Ms, p95Ms: measured.p95Ms });
        pageFaultsByOp.push({
          op: `probe:${table}`,
          minor: measured.minorPageFaults,
          major: measured.majorPageFaults,
        });
      } catch (error) {
        latencyByTable.push({ table, error: error.message });
      }
    }
    const assessment = buildStorageSplitAssessment({
      objects,
      latencyByTable,
      pageFaultsByOp,
      writesByTable: replay.writesByTable,
      crossDomainTransactions: replay.crossDomainTransactions,
      archiveGrowthCorrelation: replay.archiveGrowthCorrelation,
      baseline: replay.baseline,
      prototype: prototype.prototype || prototype,
      cacheProxies: {
        pageCount: db.pragma('page_count', { simple: true }),
        freePages: db.pragma('freelist_count', { simple: true }),
        cacheSize: db.pragma('cache_size', { simple: true }),
        cacheSpill: db.pragma('cache_spill', { simple: true }),
      },
    });
    const output = `${JSON.stringify({ dbPath, refreshCopyConfirmed: true, ...assessment }, null, 2)}\n`;
    if (args.out) fs.writeFileSync(path.resolve(args.out), output);
    else process.stdout.write(output);
  } finally {
    db.close();
  }
}

try { main(); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
