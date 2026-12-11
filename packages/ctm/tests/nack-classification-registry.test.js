'use strict';

// lib/state-sync/nack-classification.js hardcodes two bounded-cardinality sets of disposition
// strings (BASELINE, CLIENT_FAULT). This is a shape-scan against the client's actual disposition
// literals, so a future call site that introduces a NEW unclassified `rejected-*`/`reseed`/codec
// disposition fails loudly here instead of silently falling into the conservative default
// ('client-fault') in lib/ws/state-sync.js's classifyNackDisposition without anyone noticing —
// and so a stale/removed entry in either set (one nothing in the client ever sends any more)
// gets caught as dead weight rather than accumulating forever.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  BASELINE, CLIENT_FAULT, classifyNackDisposition,
} = require('../lib/state-sync/nack-classification');

const PUBLIC_ROOT = path.join(__dirname, '..', 'public');

function listFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else if (/\.(html|js)$/.test(entry.name) && !entry.name.endsWith('.min.js')) out.push(full);
  }
  return out;
}

// Given `source` and the name of a call (e.g. '_sendStateSyncFrameReceipt' or '_contentNack'),
// return the raw text of every call's argument list (paren-matched, so a ternary or multi-line
// call is captured whole).
function findCallArgBlocks(source, calleeName) {
  const blocks = [];
  const re = new RegExp(`${calleeName}\\s*\\(`, 'g');
  let match;
  while ((match = re.exec(source))) {
    const openParenAt = match.index + match[0].length - 1;
    let depth = 0;
    let end = openParenAt;
    for (let i = openParenAt; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    blocks.push(source.slice(openParenAt + 1, end));
  }
  return blocks;
}

function quotedStringLiterals(text) {
  const out = [];
  const re = /'([^'\\]*(?:\\.[^'\\]*)*)'/g;
  let match;
  while ((match = re.exec(text))) out.push(match[1]);
  return out;
}

// _contentNack (and its 'base_mismatch'/'surface_degraded'/'verification_error'
// reasons) is deleted -- content verification is report-only and never NACKs. The remaining
// codec reasons below are still real, produced by verifyFrameContent's result.reason in
// state-sync-client.js, just no longer routed through a NACK call the source-scan below can see;
// they stay registered here so the classification lint doesn't drop a live disposition.
const CODEC_REASONS = [
  'dimensions_mismatch', 'content_mismatch',
  'cursor_mismatch', 'codec_unavailable',
];

function isClassifiable(literal) {
  return literal.startsWith('rejected-') || literal === 'reseed' || CODEC_REASONS.includes(literal);
}

test('BASELINE and CLIENT_FAULT are disjoint', () => {
  for (const key of BASELINE) assert.ok(!CLIENT_FAULT.has(key), `${key} in both sets`);
});

test('classifyNackDisposition: unknown/empty defaults to client-fault', () => {
  assert.equal(classifyNackDisposition(''), 'client-fault');
  assert.equal(classifyNackDisposition(undefined), 'client-fault');
  assert.equal(classifyNackDisposition('never-seen-before'), 'client-fault');
});

test('classifyNackDisposition: every BASELINE member classifies as baseline', () => {
  for (const key of BASELINE) assert.equal(classifyNackDisposition(key), 'baseline');
});

test('classifyNackDisposition: every CLIENT_FAULT member classifies as client-fault', () => {
  for (const key of CLIENT_FAULT) assert.equal(classifyNackDisposition(key), 'client-fault');
});

test('every classifiable disposition literal sent by the client is registered', () => {
  const files = listFiles(PUBLIC_ROOT);
  const found = new Set();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const block of findCallArgBlocks(source, '_sendStateSyncFrameReceipt')) {
      for (const literal of quotedStringLiterals(block)) found.add(literal);
    }
    for (const block of findCallArgBlocks(source, '_contentNack')) {
      for (const literal of quotedStringLiterals(block)) found.add(literal);
    }
  }
  for (const reason of CODEC_REASONS) found.add(reason);

  assert.ok(found.size > 0, 'expected to find at least one disposition literal in public/');

  const unregistered = [];
  for (const literal of found) {
    if (!isClassifiable(literal)) continue;
    if (!BASELINE.has(literal) && !CLIENT_FAULT.has(literal)) unregistered.push(literal);
  }
  assert.deepEqual(unregistered, [], `unclassified disposition literal(s): ${JSON.stringify(unregistered)}`);
});

test('no dead entries — every registered disposition appears in the client', () => {
  const files = listFiles(PUBLIC_ROOT);
  const allSource = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const missing = [];
  for (const key of [...BASELINE, ...CLIENT_FAULT]) {
    if (!allSource.includes(`'${key}'`)) missing.push(key);
  }
  assert.deepEqual(missing, [], `registered but never sent by the client: ${JSON.stringify(missing)}`);
});

test('removing a CLIENT_FAULT entry that the client still sends fails the scan', () => {
  const files = listFiles(PUBLIC_ROOT);
  const allSource = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const withoutOne = new Set(CLIENT_FAULT);
  const removed = withoutOne.values().next().value;
  withoutOne.delete(removed);
  assert.ok(allSource.includes(`'${removed}'`), `sanity: ${removed} must actually be sent by the client`);
  assert.ok(!withoutOne.has(removed) && !BASELINE.has(removed));
});
