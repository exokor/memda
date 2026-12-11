#!/usr/bin/env node
'use strict';

// G-ORDER lint — freezes the transcript-ordering write sites.
//
// applyTranscriptMutation (public/js/memda-session.js) is THE transcript-ordering funnel:
// the only sanctioned writer of ws.messages/ws.auditMessages ordering and of the lifecycle
// canonical orderedIds. This lint freezes the inventory of direct write sites so it cannot
// grow silently: every direct assignment matching /ws\.(auditMessages|messages)\s*=/ and every
// /\.orderedIds\.push\(/ in the client file is counted against a checked-in EXACT count
// (lint/conv-order-writes.allowlist.json). Stale in either direction fails:
//   - count above the allowlist  => a new direct write bypassed the funnel — route it through
//     applyTranscriptMutation instead, or (for a reviewed legitimate site) update the
//     allowlist in the same commit with justification.
//   - count below the allowlist  => a site was removed — shrink the allowlist so the ceiling
//     ratchets down (same mechanism as the silent-catch count-ceiling lint).

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const allowlistPath = path.join(root, 'lint', 'conv-order-writes.allowlist.json');
const allowlist = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));

const failures = [];
for (const entry of allowlist.files) {
  const filePath = path.join(root, entry.file);
  if (!fs.existsSync(filePath)) {
    failures.push(`${entry.file}: file missing (allowlist is stale)`);
    continue;
  }
  const source = fs.readFileSync(filePath, 'utf8');
  for (const patternEntry of entry.patterns) {
    const regex = new RegExp(patternEntry.pattern, 'g');
    const actual = (source.match(regex) || []).length;
    if (actual !== patternEntry.count) {
      const direction = actual > patternEntry.count
        ? 'NEW direct transcript write(s) bypassing applyTranscriptMutation — route through the funnel'
        : 'write site(s) removed — ratchet the allowlist count down';
      failures.push(
        `${entry.file}: pattern ${patternEntry.pattern} expected exactly `
        + `${patternEntry.count} matches, found ${actual} (${direction})`);
    }
  }
}

if (failures.length) {
  console.error('[conv-order-write-lint] G-ORDER FAILED:');
  for (const failure of failures) console.error('  - ' + failure);
  console.error(`  Allowlist: packages/ctm/${path.relative(root, allowlistPath)}`);
  process.exit(1);
}
console.log('[conv-order-write-lint] G-ORDER ok');
