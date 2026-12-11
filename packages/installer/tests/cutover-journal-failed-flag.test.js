'use strict';

// Journal hygiene. A step that fails
// keeps `state: 'started', failed: true`; a retry that succeeds must leave NO `failed` key.
// Synthetic temp HOME only; every system seam is injected.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SW = require('../lib/cutover/switch');
const { currentMigrator, writeReceiptFile } = require('../lib/migrate/receipt');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');

const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('markStep clears failed on done and skipped; failed stays on started', () => {
  const journal = { steps: [] };
  SW.markStep(journal, 's', 'started', { at: 'T0' });
  SW.stepRecord(journal, 's').failed = true;
  SW.markStep(journal, 's', 'started', { at: 'T1' });
  assert.equal(SW.stepRecord(journal, 's').failed, true, 'a re-started step keeps its failed flag until it finishes');
  SW.markStep(journal, 's', 'done', { at: 'T2' });
  assert.equal('failed' in SW.stepRecord(journal, 's'), false);
  SW.stepRecord(journal, 's').failed = true;
  SW.markStep(journal, 's', 'skipped', { at: 'T3' });
  assert.equal('failed' in SW.stepRecord(journal, 's'), false);
});

test('a failing migrate step journals failed:true; the retry that succeeds leaves no failed key', async (t) => {
  const home = tmp(t, 'sw-failed-flag-');
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.mkdirSync(path.join(checkout, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  const receipt = writeReceiptFile({
    scratchDir: tmp(t, 'sw-failed-flag-rc-'),
    receipt: {
      schema: 1, at: '2026-11-21T00:00:00.000Z', migrator: currentMigrator(),
      source: { root: '.', brain: { path: null, resolvedFrom: null, carried: [] } },
      counts: {}, go: true, failed: [], sourceChanged: [], sourceChangedTotal: 0,
    },
  }).file;
  let ok = false;
  const deps = {
    fs, platform: 'linux', env: {}, run: () => ({ status: 0, stdout: '' }),
    exec: () => ({ status: 0, stdout: '', stderr: '' }), httpGet: async () => 200, isPortFree: async () => true,
    listProcesses: () => [], sleep: async () => {}, now: () => 'T0', log: () => {}, nodeBin: '/opt/node/bin/node',
    migrate: async () => (ok ? { ok: true, exitCode: 0, refusals: [] } : { ok: false, exitCode: 1, refusals: ['synthetic failure'] }),
    realHome: true, receipt, home, checkout, legacySource,
  };

  const first = await SW.runSwitch(deps);
  assert.notEqual(first.exitCode, 0, JSON.stringify(first.refusals));
  const failedSteps = SW.readJournal(home, fs).steps.filter((step) => step.failed);
  assert.equal(failedSteps.length >= 1, true, 'the failing step is journaled failed');
  for (const step of failedSteps) assert.equal(step.state, 'started', `${step.name} stays started while failed`);
  const failedNames = failedSteps.map((step) => step.name);

  ok = true;
  const second = await SW.runSwitch(deps);
  assert.equal(second.exitCode, 0, JSON.stringify(second.refusals));
  const journal = SW.readJournal(home, fs);
  for (const name of failedNames) {
    const record = SW.stepRecord(journal, name);
    assert.equal(record.state, 'done', name);
    assert.equal('failed' in record, false, `${name} has no failed key after a successful retry`);
  }
  assert.equal(journal.steps.some((step) => 'failed' in step), false);
});
