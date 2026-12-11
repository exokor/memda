#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LEDGER = path.join(ROOT, 'lib', 'client-write-path-lint-exemptions.json');

function splitKey(key) {
  const parts = String(key || '').split('\t');
  return { file: parts[0], kind: parts[1], owner: parts[2], text: parts.slice(3).join('\t') };
}

function retargetEntries(entries, sources) {
  let changed = 0;
  const next = entries.map((entry) => {
    const parsed = splitKey(entry.key);
    if (parsed.file !== 'public/index.html') return entry;
    if (sources[parsed.file]?.includes(parsed.text)) return entry;
    const matches = Object.entries(sources)
      .filter(([file, source]) => file !== 'public/index.html' && source.includes(parsed.text))
      .map(([file]) => file);
    const ownerNeedle = 'function ' + parsed.owner;
    const ownedMatches = matches.filter((file) => sources[file].includes(ownerNeedle));
    const resolved = ownedMatches.length === 1 ? ownedMatches : matches;
    if (resolved.length !== 1) {
      throw new Error('cannot uniquely retarget ' + entry.key + '; matches=' + matches.join(','));
    }
    changed += 1;
    return { ...entry, key: [resolved[0], parsed.kind, parsed.owner, parsed.text].join('\t') };
  });
  return { entries: next, changed };
}

function main() {
  const ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  const files = ['public/index.html'];
  for (const dir of ['public/js/terminal', 'public/js/core']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir)).sort()) {
      if (name.endsWith('.js')) files.push(dir + '/' + name);
    }
  }
  const sources = Object.fromEntries(files.map((file) => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]));
  const result = retargetEntries(ledger.entries || [], sources);
  if (!result.changed) throw new Error('no client write-path exemptions required retargeting');
  fs.writeFileSync(LEDGER, JSON.stringify({ ...ledger, entries: result.entries }, null, 2) + '\n');
  console.log('[retarget-client-write-exemptions] retargeted ' + result.changed + ' entries');
}

if (require.main === module) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { splitKey, retargetEntries };
