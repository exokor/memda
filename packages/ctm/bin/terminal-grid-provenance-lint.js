#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const targets = [path.join(root, 'server.js')];

function collectFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full);
    else if (/\.(?:html|js)$/.test(entry.name)) targets.push(full);
  }
}

collectFiles(path.join(root, 'public'));

const forbidden = [
  { label: 'literal terminalDimsMeasured', pattern: /\bterminalDimsMeasured\s*:\s*(?:true|false)\b/g },
  { label: 'literal gridSource', pattern: /\bgridSource\s*:\s*['"][^'"]*['"]/g },
];
const failures = [];
for (const file of targets) {
  const source = fs.readFileSync(file, 'utf8');
  for (const rule of forbidden) {
    for (const match of source.matchAll(rule.pattern)) {
      const line = source.slice(0, match.index).split('\n').length;
      failures.push(`${path.relative(root, file)}:${line}: ${rule.label}`);
    }
  }
}

const ceiling = 0;
if (failures.length > ceiling) {
  console.error(failures.join('\n'));
  console.error(`terminal-grid provenance literal count ${failures.length} exceeds ceiling ${ceiling}`);
  process.exitCode = 1;
} else {
  console.log(`terminal-grid provenance lint passed (ceiling ${ceiling})`);
}
