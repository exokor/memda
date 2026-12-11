#!/usr/bin/env node
'use strict';

// CLI
// wrapper around lib/restricted-host-sweep.js's sweepRestrictedHostText().
//
//   node bin/restricted-host-sweep.js --report            (default; read-only)
//   node bin/restricted-host-sweep.js --apply --yes        (mutates; user-gated)
//   node bin/restricted-host-sweep.js --report --db <path> (tests only)
//
// --report always opens the target DB readonly and always runs with
// dryRun:true, regardless of any other flag — it is safe against a live
// brain by construction. --apply mutates and REQUIRES --yes; it refuses to
// run against a database that was only opened readonly (belt-and-suspenders:
// the report path never even attempts a write handle).

const path = require('node:path');
const { sweepRestrictedHostText, listRestrictedHosts, resolveDataDir } = require('../lib/restricted-host-sweep');

function parseArgs(argv) {
  const args = { mode: 'report', dbPath: undefined, yes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report') args.mode = 'report';
    else if (arg === '--apply') args.mode = 'apply';
    else if (arg === '--yes') args.yes = true;
    else if (arg === '--db') args.dbPath = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`restricted-host-sweep: unrecognized argument "${arg}"`);
  }
  return args;
}

function printTable(result) {
  const rows = [
    ['scanned', result.scanned],
    ['knowledgeRedacted', result.knowledgeRedacted],
    ['memoriesRedacted', result.memoriesRedacted],
    ['staleAllowCorrected', result.staleAllowCorrected],
    ['skipped', result.skipped.length],
  ];
  const width = Math.max(...rows.map(([k]) => k.length));
  console.log('restricted-host-sweep report');
  console.log('-'.repeat(width + 12));
  for (const [key, value] of rows) {
    console.log(`${key.padEnd(width)}  ${value}`);
  }
  if (result.skipped.length) {
    console.log('\nskipped (needs manual review):');
    for (const s of result.skipped) console.log(`  ${s.id}  ${s.reason}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: restricted-host-sweep.js [--report|--apply] [--yes] [--db <path>]');
    return;
  }

  const dryRun = args.mode !== 'apply';
  if (args.mode === 'apply' && !args.yes) {
    console.error('restricted-host-sweep: --apply requires --yes (explicit confirmation — this mutates the brain DB).');
    process.exitCode = 1;
    return;
  }

  const dataDir = args.dbPath ? path.dirname(args.dbPath) : resolveDataDir();
  const result = await sweepRestrictedHostText({
    dataDir,
    dbPath: args.dbPath,
    hosts: listRestrictedHosts(),
    dryRun,
  });

  printTable(result);
  console.log('\nJSON:');
  console.log(JSON.stringify({ mode: args.mode, dryRun, dataDir, ...result }, null, 2));

  if (args.mode === 'apply') {
    console.log(`\napplied — ${result.knowledgeRedacted + result.staleAllowCorrected} knowledge row(s), ${result.memoriesRedacted} memories row(s) mutated.`);
  } else {
    console.log('\nreport-only — no rows were mutated. Re-run with --apply --yes after reviewing this report to mutate.');
  }
}

main().catch((error) => {
  console.error(`restricted-host-sweep: ${error.message}`);
  process.exitCode = 1;
});
