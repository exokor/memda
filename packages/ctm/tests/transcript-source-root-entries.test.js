'use strict';

// lib/transcript-source.js — listTranscriptRootEntriesSync, the named passthrough of fs.readdirSync
// that lib/resume-preflight.js's stale-DB recovery scan of ~/.claude/projects now uses instead of
// calling fs.readdirSync itself (transcript-open ratchet). The contract is deliberate identity with
// fs.readdirSync: raw entry names, filesystem order, and the same thrown error — no filtering, no
// sorting, no withFileTypes — so a caller's candidate order and missing-directory handling are
// unchanged. These tests pin that identity.
//
// Everything is a mkdtemp'd scratch dir under the OS temp root (H-7: never write inside the repo
// tree); no process.env is written at module scope and no handle is left open.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { listTranscriptRootEntriesSync } = require('../lib/transcript-source');

const tempRoots = [];

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-root-entries-'));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

test('listTranscriptRootEntriesSync is identical to fs.readdirSync over a mixed root', () => {
  const dir = makeTempRoot();
  fs.mkdirSync(path.join(dir, 'alpha'));
  fs.mkdirSync(path.join(dir, 'beta'));
  fs.writeFileSync(path.join(dir, 'gamma.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'delta.jsonl.bak'), '');

  assert.deepEqual(listTranscriptRootEntriesSync(dir), fs.readdirSync(dir));
});

test('listTranscriptRootEntriesSync throws ENOENT for a missing directory, like fs.readdirSync', () => {
  const dir = makeTempRoot();
  assert.throws(() => listTranscriptRootEntriesSync(path.join(dir, 'nope')), { code: 'ENOENT' });
});

test('listTranscriptRootEntriesSync returns [] for an empty directory', () => {
  const dir = makeTempRoot();
  assert.deepEqual(listTranscriptRootEntriesSync(dir), []);
});
