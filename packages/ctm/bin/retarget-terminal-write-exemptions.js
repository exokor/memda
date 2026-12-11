#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const lint = require('./terminal-write-lint');

const ROOT = path.resolve(__dirname, '..');
const LEDGER = path.join(ROOT, 'lib', 'terminal-write-lint-exemptions.json');

function keySuffix(key) {
  return String(key || '').split('\t').slice(1).join('\t');
}

function retargetEntries(entries, activeSites) {
  let changed = 0;
  const bySuffix = new Map();
  for (const site of activeSites) {
    const suffix = keySuffix(site.key);
    if (!bySuffix.has(suffix)) bySuffix.set(suffix, []);
    bySuffix.get(suffix).push(site);
  }
  const activeKeys = new Set(activeSites.map(site => site.key));
  const next = entries.map(entry => {
    if (activeKeys.has(entry.key)) return entry;
    const matches = bySuffix.get(keySuffix(entry.key)) || [];
    if (matches.length !== 1) {
      throw new Error(`cannot uniquely retarget terminal-write entry ${entry.key}; matches=${matches.length}`);
    }
    const site = matches[0];
    changed += 1;
    return { ...entry, key: site.key, site: `${site.rel}:${site.line}` };
  });
  return { entries: next, changed };
}

function main() {
  const ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  const activeSites = lint.scan().filter(site => site.role === 'raw');
  if (process.argv.includes('--prune-stale')) {
    const activeKeys = new Set(activeSites.map(site => site.key));
    const activeEntries = (ledger.entries || []).filter(entry => activeKeys.has(entry.key));
    const missing = activeSites.filter(site => !activeKeys.has(site.key)
      || !activeEntries.some(entry => entry.key === site.key));
    if (missing.length) throw new Error('cannot prune stale exemptions while ' + missing.length + ' active raw sites are unledgered');
    if (activeEntries.length > Number(ledger.ceiling || 0)) {
      throw new Error('cannot lower terminal-write ceiling below active count ' + activeEntries.length);
    }
    const removed = (ledger.entries || []).length - activeEntries.length;
    if (!removed) throw new Error('no stale terminal-write exemptions to prune');
    fs.writeFileSync(LEDGER, JSON.stringify({
      ...ledger,
      ceiling: activeEntries.length,
      entries: activeEntries,
    }, null, 2) + '\n');
    console.log('[retarget-terminal-write-exemptions] pruned ' + removed + ' stale entries; ceiling=' + activeEntries.length);
    return;
  }
  const result = retargetEntries(ledger.entries || [], activeSites);
  if (!result.changed) throw new Error('no terminal-write exemptions required retargeting');
  fs.writeFileSync(LEDGER, JSON.stringify({ ...ledger, entries: result.entries }, null, 2) + '\n');
  console.log(`[retarget-terminal-write-exemptions] retargeted ${result.changed} entries`);
}

if (require.main === module) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { keySuffix, retargetEntries };
