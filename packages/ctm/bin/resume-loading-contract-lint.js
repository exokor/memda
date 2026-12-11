#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const clientState = fs.readFileSync(path.join(root, 'public', 'js', 'resume-state.js'), 'utf8');
const clientHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const failures = [];

if (/msPerGiB|22000|function\s+resumeEtaMs/.test(clientState)) {
  failures.push('public resume-state must not own an independent ETA model');
}
if (clientHtml.includes('.resume-pending-input-echo') || clientHtml.includes('▌ — will send')) {
  failures.push('legacy terminal-like pending-input hint is still present');
}
for (const forbidden of [
  '_pendingResumeInput',
  '_renderReadinessBanner',
  "case 'input-flushed'",
  "case 'input-held'",
  "case 'resume-input-receipt'",
  'Queued in this tab',
]) {
  if (clientHtml.includes(forbidden)) {
    failures.push(`resume-local delayed-delivery UI is still present (${JSON.stringify(forbidden)})`);
  }
}

// The scan covers the whole public/ tree (not just index.html) — mirrors
// tests/resume-loading-banner.test.js's walk, since either literal could resurface in a
// split-out public/js/*.js file without ever touching index.html.
function countAcrossPublic(pattern) {
  const publicDir = path.join(root, 'public');
  let total = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const contents = fs.readFileSync(full, 'utf8');
        const matches = contents.match(pattern);
        if (matches) total += matches.length;
      }
    }
  };
  walk(publicDir);
  return total;
}

// The literal never appears anywhere in public/ — not just inside the banner function.
{
  const count = countAcrossPublic(/Waiting for your response/g);
  if (count) {
    failures.push(`'Waiting for your response' still appears in public/ (${count}×)`);
  }
}

// The dead enteredAwaitingUser mirror must stay fully removed from the client bundle.
{
  const count = countAcrossPublic(/_resumeEnteredAwaitingUser/g);
  if (count) {
    failures.push(`_resumeEnteredAwaitingUser still appears in public/ (${count}×)`);
  }
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log('resume-loading contract lint passed');
}
