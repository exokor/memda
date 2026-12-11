'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A `switch --apply` runs only on the back
// of a FRESH, GREEN rehearsal receipt.
//
// Driven through the real entry points: `runSwitch` exactly as the CLI calls it (injected
// exec/run/httpGet/migrate, a temp HOME, no service manager and no port), plus `main()` in-process for the
// CLI's own `--receipt` wiring. The receipt the switch reads is written by the PRODUCTION writer
// (`writeReceiptFile`) with THIS code's own `currentMigrator()` hash, so the gate is exercised through the
// real `checkReceipt`'s rule; the stale / not-green cases are produced by overriding the fields it reads.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SW = require('../lib/cutover/switch');
const { LEGACY } = require('../lib/brand');
const { currentMigrator, writeReceiptFile } = require('../lib/migrate/receipt');
// The checkout layout in THIS tree, never spelled (layout-literal-lint): the service step has to resolve
// a real CTM entry, exactly as the sibling switch suite's fixture does.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');
const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t) {
  const home = tmpDir(t, 'cw-receipt-');
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.mkdirSync(path.join(checkout, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { home, checkout, legacySource };
}

// Every file under `dir` with its sha256: the proof that a refused switch wrote nothing.
function snapshotFiles(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(path.relative(dir, full), crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function deps(overrides = {}) {
  const migrateCalls = [];
  const opts = {
    fs,
    platform: 'linux',
    env: {},
    run: () => ({ status: 0, stdout: '' }), // git status --porcelain: a clean checkout
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    httpGet: async () => 200,
    isPortFree: async () => true,
    listProcesses: () => [],
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    migrate: async (options) => { migrateCalls.push(options); return { ok: true, exitCode: 0, refusals: [] }; },
    realHome: true,
    ...overrides,
  };
  return { opts, migrateCalls };
}

// A schema-1 receipt written by the production writer, tied to THIS code's migrator hash. `overrides`
// produces the stale / not-green / different-source-home cases the gate has to refuse.
function writeReceipt(t, overrides = {}) {
  const scratch = tmpDir(t, 'cw-receipt-scratch-');
  const specimen = {
    schema: 1,
    at: '2026-11-21T00:00:00.000Z',
    migrator: currentMigrator(),
    source: { root: '.', brain: { path: null, resolvedFrom: null, carried: [] } },
    counts: {},
    go: true,
    failed: [],
    sourceChanged: [],
    sourceChangedTotal: 0,
    ...overrides,
  };
  return writeReceiptFile({ scratchDir: scratch, receipt: specimen }).file;
}

test('--apply with no receipt is refused before any effect, naming the flag and the remedy', async (t) => {
  const w = world(t);
  const before = snapshotFiles(w.home);
  const { opts, migrateCalls } = deps();
  const result = await SW.runSwitch({ ...opts, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.equal(result.ok, false);
  assert.equal(migrateCalls.length, 0, 'the migrator was never reached');
  const refusal = result.refusals.join('\n');
  assert.match(refusal, /--receipt/, 'the flag is named');
  assert.match(refusal, /create-memda migrate --rehearse/, 'and the remedy');
  assert.deepEqual(result.receipt, { file: null, ok: false, stale: false, switchReady: false, liveEvidence: false, backing: null, reason: 'no --receipt was given' });
  assert.deepEqual(snapshotFiles(w.home), before, 'nothing was written');
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'no journal was written');
  assert.deepEqual(result.steps, [], 'no step ran');
});

test('a stale receipt is refused, naming both hashes', async (t) => {
  const w = world(t);
  const staleSha = 'a'.repeat(64);
  const file = writeReceipt(t, { migrator: { package: 'fixture-migrator', version: '0.0.0', sha256: staleSha } });
  const { opts, migrateCalls } = deps();
  const result = await SW.runSwitch({ ...opts, receipt: file, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const refusal = result.refusals.join('\n');
  assert.ok(refusal.includes(staleSha), `names the receipt's hash: ${refusal}`);
  assert.ok(refusal.includes(currentMigrator().sha256), `names this code's hash: ${refusal}`);
  assert.equal(result.receipt.stale, true);
  assert.equal(result.receipt.ok, false);
  assert.equal(result.receipt.switchReady, false);
  assert.equal(migrateCalls.length, 0);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false);
});

test('a schema-valid but not-green receipt (go:false / source changed) is refused', async (t) => {
  const w = world(t);
  const file = writeReceipt(t, { go: false, failed: ['sourceUnchanged'], sourceChanged: ['live-data/state.json'], sourceChangedTotal: 1 });
  const { opts, migrateCalls } = deps();
  const result = await SW.runSwitch({ ...opts, receipt: file, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.equal(result.receipt.ok, true, 'the hash and schema are fine: it is the verdict that is not green');
  assert.equal(result.receipt.switchReady, false);
  const refusal = result.refusals.join('\n');
  assert.match(refusal, /go=false/);
  assert.match(refusal, /1 source path\(s\) changed/);
  assert.equal(migrateCalls.length, 0);
});

test('a fresh green receipt lets --apply proceed, and the journal records it (file + migrator sha)', async (t) => {
  const w = world(t);
  const file = writeReceipt(t);
  const { opts, migrateCalls } = deps();
  const result = await SW.runSwitch({ ...opts, receipt: file, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.ok, true);
  assert.equal(result.receipt.switchReady, true);
  assert.equal(result.receipt.backing, 'quiesced-go', 'a fresh green go is the existing quiesced-go backing');
  assert.equal(result.receipt.stale, false);
  assert.equal(result.receipt.file, file);
  assert.equal(result.receipt.migratorSha, currentMigrator().sha256);
  assert.deepEqual(migrateCalls.map((call) => call.verb), ['apply'], 'the migrator actually ran');

  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.deepEqual(journal.receipt, { file, migratorSha: currentMigrator().sha256, backing: 'quiesced-go', at: 'T0' });
  assert.deepEqual(Object.keys(journal.receipt).sort(), ['at', 'backing', 'file', 'migratorSha'], 'the file, the hash and the backing only: nothing else is copied out of the receipt');
});

test('--rollback needs no receipt (a machine that must go back is the one whose receipt is gone)', async (t) => {
  const w = world(t);
  const { opts } = deps();
  const result = await SW.runSwitch({ ...opts, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt, null, 'the rollback reports no receipt verdict');
  assert.equal(result.refusals.some((line) => line.includes('--receipt')), false);
  assert.equal(result.rolledBack.length, 0, 'nothing to undo yet, and that is fine');

  // `--rollback --delete-rolled-back` is the other receipt-free path.
  const dry = await SW.runSwitch({ ...deps().opts, verb: 'rollback', dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.refusals));
  assert.equal(dry.receipt, null);
});

test('a crashed --apply is retryable with the SAME receipt (the receipt is not consumed)', async (t) => {
  const w = world(t);
  const file = writeReceipt(t);
  const stop = new Error('stop-after:migrate');
  const first = deps({ crash: (name) => { if (name === 'migrate') throw stop; } });
  await assert.rejects(
    SW.runSwitch({ ...first.opts, receipt: file, home: w.home, checkout: w.checkout, legacySource: w.legacySource }),
    (error) => error === stop,
  );
  assert.equal(fs.existsSync(file), true, 'the receipt file is untouched');
  // The evidence was durable BEFORE the crash: the receipt that backed the run is already journaled.
  const crashed = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.deepEqual(crashed.receipt, { file, migratorSha: currentMigrator().sha256, backing: 'quiesced-go', at: 'T0' });

  const second = deps();
  const result = await SW.runSwitch({ ...second.opts, receipt: file, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.ok, true, 'the same still-fresh receipt backs the retry');
  assert.deepEqual(second.migrateCalls.map((call) => call.verb), ['apply'], 'the resumed run re-ran the migrator step');
  assert.deepEqual(result.steps.filter((step) => step.skipped).map((step) => step.name), ['preflight', 'quiesce', 'rehearse'],
    'the steps the crashed run had finished are skipped on the retry, the rest re-run (rehearse is the quiesced-go no-op)');
});

test('--dry-run reports the receipt verdict and refuses nothing', async (t) => {
  const w = world(t);
  const base = { dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource };

  const none = await SW.runSwitch({ ...deps().opts, ...base });
  assert.equal(none.exitCode, 0, JSON.stringify(none.refusals));
  assert.deepEqual(none.receipt, { file: null, ok: false, stale: false, switchReady: false, liveEvidence: false, backing: null, reason: 'no --receipt was given' });
  assert.ok(none.notes.some((line) => line.includes('would refuse')), `the dry run says so: ${JSON.stringify(none.notes)}`);

  const staleFile = writeReceipt(t, { migrator: { package: 'fixture-migrator', version: '0.0.0', sha256: 'b'.repeat(64) } });
  const stale = await SW.runSwitch({ ...deps().opts, ...base, receipt: staleFile });
  assert.equal(stale.exitCode, 0, JSON.stringify(stale.refusals));
  assert.equal(stale.receipt.stale, true);
  assert.equal(stale.receipt.ok, false);

  const greenFile = writeReceipt(t);
  const green = await SW.runSwitch({ ...deps().opts, ...base, receipt: greenFile });
  assert.equal(green.exitCode, 0, JSON.stringify(green.refusals));
  assert.equal(green.receipt.ok, true);
  assert.equal(green.receipt.switchReady, true);
  assert.ok(green.notes.some((line) => line.includes('fresh green go')), `the dry run says so: ${JSON.stringify(green.notes)}`);

  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'no switch wrote a journal');
});

// ---- the CLI's own --receipt wiring --------------------------------------------------------------

// Run `main` with process.stderr captured (the usage path writes the HELP there).
async function withCapturedStderr(fn) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); return rest.length ? original.call(process.stderr, chunk, ...rest) : true; };
  try {
    return { code: await fn(), stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

function cliCheckout(t, w) {
  const childProcess = require('node:child_process');
  childProcess.execFileSync('git', ['init', '-q'], { cwd: w.checkout });
  childProcess.execFileSync('git', ['add', '-A'], { cwd: w.checkout });
  childProcess.execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'x'], { cwd: w.checkout });
}

test('the CLI lifts --receipt for switch and refuses --apply without one', async (t) => {
  const w = world(t);
  // A throwaway port nobody holds: the real probe must never reach this machine's own listeners.
  const PORT = '46531';
  const legacyHome = path.join(w.home, 'legacy', LEGACY.homeDirName);
  fs.mkdirSync(path.join(legacyHome, 'data'), { recursive: true });
  // The migrator validates --legacy-source as a legacy checkout: <legacy product dir>/package.json.
  fs.mkdirSync(path.join(w.legacySource, LEGACY.spellings[8]), { recursive: true });
  fs.writeFileSync(path.join(w.legacySource, LEGACY.spellings[8], 'package.json'), '{}\n');
  const { main } = require('../bin/create-memda');
  const lines = [];
  const cliDeps = { fs, env: {}, log: (line) => lines.push(line), warn: () => {}, listProcesses: () => [] };

  // --apply with no receipt: refused (exit 1), the flag named, nothing written. --real-home clears the
  // sandbox guard so the RECEIPT refusal is what is being observed.
  const code = await main(['switch', '--checkout', w.checkout, '--legacy-source', w.legacySource, '--home', w.home, '--port', PORT, '--real-home', '--apply', '--json'], cliDeps);
  assert.equal(code, 1, lines.join('\n'));
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(payload.exitCode, 1);
  assert.match(payload.refusals.join('\n'), /--receipt/);
  assert.match(payload.refusals.join('\n'), /create-memda migrate --rehearse/);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'nothing was written');

  // --dry-run: the verdict is reported and nothing is refused, with or without a receipt.
  cliCheckout(t, w);
  const dryLines = [];
  const dryCode = await main(
    ['switch', '--checkout', w.checkout, '--legacy-source', w.legacySource, '--home', w.home, '--from', legacyHome, '--port', PORT, '--dry-run', '--json'],
    { ...cliDeps, log: (line) => dryLines.push(line) },
  );
  assert.equal(dryCode, 0, dryLines.join('\n'));
  const dryPayload = JSON.parse(dryLines[dryLines.length - 1]);
  assert.equal(dryPayload.receipt.ok, false);
  assert.equal(dryPayload.receipt.file, null);

  const greenFile = writeReceipt(t);
  const greenLines = [];
  const greenCode = await main(
    ['switch', '--checkout', w.checkout, '--legacy-source', w.legacySource, '--home', w.home, '--from', legacyHome, '--port', PORT, '--receipt', greenFile, '--dry-run', '--json'],
    { ...cliDeps, log: (line) => greenLines.push(line) },
  );
  assert.equal(greenCode, 0, greenLines.join('\n'));
  const greenPayload = JSON.parse(greenLines[greenLines.length - 1]);
  assert.equal(greenPayload.receipt.ok, true, 'the flag reached runSwitch');
  assert.equal(greenPayload.receipt.file, greenFile);

  // Both `--receipt` mistakes are usage problems (exit 2, nothing written), refused by the CLI itself.
  const outside = await withCapturedStderr(() => main(['install', '--receipt', '/tmp/x'], { fs, env: {}, log: () => {}, warn: () => {} }));
  assert.equal(outside.code, 2);
  assert.match(outside.stderr, /--receipt is only for/);

  const noValue = await withCapturedStderr(() => main(['switch', '--checkout', '/co', '--receipt'], { fs, env: {}, log: () => {}, warn: () => {} }));
  assert.equal(noValue.code, 2);
  assert.match(noValue.stderr, /--receipt needs a value/);
});
