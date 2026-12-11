'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The LIVE-EVIDENCE design of the
// cutover switch (packages/installer/lib/cutover/switch.js): a fresh live rehearsal receipt admits the
// operator to preflight and quiesce only; the switch then stops the writers and re-proves the now
// quiesced source with the EXISTING rehearsal code (STEPS[2] `rehearse`) before it migrates. A
// quiesced-go receipt (the existing path) skips that step.
//
// Driven through the real entry points: `runSwitch` exactly as the CLI calls it, with the REHEARSAL
// verb run by the production `runMigrate` on a synthetic quiesced home (the fixture shape
// migrate-rehearse-brand.test.js uses), while the switch's own migrate step is stubbed. The receipts
// the gate reads are written by the production writer (`writeReceiptFile`) with THIS code's own
// `currentMigrator()` hash.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SW = require('../lib/cutover/switch');
const { runMigrate } = require('../lib/migrate');
const { LEGACY, CURRENT } = require('../lib/brand');
const { currentMigrator, writeReceiptFile } = require('../lib/migrate/receipt');
// The checkout layout in THIS tree, never spelled (layout-literal-lint): the service step has to
// resolve a real CTM entry, exactly as the sibling switch suites' fixtures do.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');
const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const INTEGER_COLUMNS = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);

const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A synthetic legacy install home named for the brand's legacy home dir, whose every table/column comes
// from the committed manifest (so the census is clean by construction). `unclassified` adds one entry
// the manifest does not know -- the migrator's exit-1 refusal, which is how a red in-window rehearsal is
// produced deterministically (nothing is written while the test runs, so a real source change is not
// available).
function syntheticLegacyHome(sourceRoot, { unclassified = false } = {}) {
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  const columns = COLUMN_CLASSES.dbs['core.db'].tables.worker_sessions;
  const defs = Object.keys(columns).map((column) => `${qi(column)} ${INTEGER_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}${column === 'ctm_session_id' ? ' PRIMARY KEY' : ''}`);
  core.exec(`CREATE TABLE ${qi('worker_sessions')} (${defs.join(', ')})`);
  const row = {
    ctm_session_id: 's1', parent_ctm_session_id: '', parent_input: 'do the thing', agent: 'claude',
    route_alias: 'default', model: '', report_path: `${sourceRoot}/data/worker-reports/r1.md`,
    created_at: '2026-01-01T00:00:00Z', terminal_at: '', terminal_status: '', failure_json: '',
    consumed_at: '', acknowledged_at: '', hidden_at: '',
    launch_json: JSON.stringify({ briefPath: `${sourceRoot}/data/brief.md`, cwd: `${sourceRoot}/work` }),
    runtime_json: JSON.stringify({ progress: [] }), generation: 1, hide_at: '',
  };
  const names = Object.keys(row);
  core.prepare(`INSERT INTO ${qi('worker_sessions')} (${names.map(qi).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
  core.close();
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  write(path.join(sourceRoot, '.machine-id'), 'machine-1\n');
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  if (unclassified) write(path.join(dataDir, 'weird-thing.bin'), 'nobody classified me\n');
}

// A switch world: the temp HOME the new checkout runs from, the new checkout's two manifest-driven
// entrypoints, a legacy checkout dir, and the migration SOURCE home (outside the switch's own cutover
// dir, so the in-window rehearsal's scratch cannot contain it).
function world(t, { unclassified = false } = {}) {
  const base = tmpDir(t, 'cw-window-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.mkdirSync(path.join(checkout, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  const legacySource = path.join(home, 'legacy-co');
  // The window step runs the REAL migrator, which validates --legacy-source as a legacy checkout
  // (`<dir>/<legacy product dir>/package.json`), so the fixture has to be one.
  fs.mkdirSync(path.join(legacySource, LEGACY.spellings[8]), { recursive: true });
  fs.writeFileSync(path.join(legacySource, LEGACY.spellings[8], 'package.json'), '{}\n');
  const from = path.join(base, 'source', LEGACY.homeDirName);
  syntheticLegacyHome(from, { unclassified });
  return { base, home, checkout, legacySource, from };
}

// ---- the two receipt shapes the gate reads -------------------------------------------------------

function writeReceipt(t, overrides = {}) {
  const scratch = tmpDir(t, 'cw-window-receipt-');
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

// A fresh green QUIESCED go: `go:true`, nothing changed -- the existing path (backing 'quiesced-go').
function greenReceipt(t) {
  return writeReceipt(t);
}

// A LIVE receipt meeting every documented criterion (receipt.js liveEvidenceGaps): the hash is fresh
// (writeReceipt carries currentMigrator()), `liveWritesOnly` is true with nothing unexplained, every
// count is 0 except the single source-changed refusal (`counts.refusals === 1`, `failed:
// ['refusals','sourceUnchanged']`), and the sandboxed apply and its verifier both said ok. `go` is false
// and `switchReady` false: a live receipt never backs a migrate. `overrides` breaks exactly one criterion.
function liveReceipt(t, overrides = {}) {
  return writeReceipt(t, {
    go: false,
    failed: ['refusals', 'sourceUnchanged'],
    counts: { refusals: 1 },
    sourceChanged: ['live-data/state.json'],
    sourceChangedTotal: 1,
    sourceChangedByClass: { sqlite: 1 },
    sourceChangedUnexplained: [],
    liveWritesOnly: true,
    apply: { ok: true, exitCode: 0 },
    verify: { ok: true, mismatches: 0, dbs: 1 },
    ...overrides,
  });
}

// The switch seams. The REHEARSAL verb runs the production migrator (so the in-window step really
// exercises the existing rehearsal code on the synthetic home); the switch's own migrate step is a stub.
function fakes(t, overrides = {}) {
  const verbs = [];
  const rehearsals = [];
  const execCalls = [];
  const migrate = async (options) => {
    verbs.push(options.verb);
    if (options.verb === 'rehearse') { rehearsals.push(options); return runMigrate(options); }
    return { ok: true, exitCode: 0, refusals: [] };
  };
  const deps = {
    fs,
    platform: 'linux',
    env: {},
    run: () => ({ status: 0, stdout: '' }), // git status --porcelain: clean
    exec: (file, args = []) => { execCalls.push([file, ...args]); return { status: 0, stdout: '', stderr: '' }; },
    httpGet: async () => 200,
    isPortFree: async () => true,
    listProcesses: () => [],
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    migrate,
    realHome: true,
    receipt: liveReceipt(t),
    ...overrides,
  };
  return { deps, verbs, rehearsals, execCalls };
}

function run(t, w, overrides = {}) {
  const f = fakes(t, overrides);
  const promise = SW.runSwitch({ ...f.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: w.from });
  return { ...f, promise };
}

function journalFor(home) {
  return JSON.parse(fs.readFileSync(SW.journalFile(home), 'utf8'));
}

// ---- (a) a quiesced-go receipt keeps the existing path: no in-window rehearsal --------------------

test('a quiesced-go receipt skips the in-window rehearsal (the existing path, unchanged)', async (t) => {
  const w = world(t);
  const out = await run(t, w, { receipt: greenReceipt(t) });
  const result = await out.promise;

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.backing, 'quiesced-go');
  assert.deepEqual(out.verbs, ['apply'], 'no rehearsal ran: the quiesced-go path goes straight to migrate');
  assert.deepEqual(result.steps.filter((step) => step.skipped).map((step) => step.name), ['rehearse'], 'the in-window step is the only skip');
  const journal = journalFor(w.home);
  assert.equal(journal.windowEvidence, undefined, 'no window evidence is recorded for a quiesced go');
  assert.deepEqual(journal.receipt.backing, 'quiesced-go');
});

// ---- (b) a live-evidence receipt: preflight, quiesce, in-window rehearsal green, migrate ----------

test('a live-evidence receipt stops the writers, re-rehearses the quiesced source, then migrates', async (t) => {
  const w = world(t);
  const out = await run(t, w, { receipt: liveReceipt(t) });
  const result = await out.promise;

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.backing, 'live-evidence');
  // The REAL rehearsal code ran on the ACTUAL source, in the window.
  assert.deepEqual(out.verbs, ['rehearse', 'apply'], 'the in-window rehearsal then the migrate');
  assert.deepEqual(result.steps.map((step) => step.name), [...SW.STEPS]);
  const rehearseStep = result.steps.find((step) => step.name === 'rehearse');
  assert.equal(rehearseStep.state, 'done');
  assert.equal(rehearseStep.skipped, undefined, 'the step really ran');
  assert.equal(result.windowRehearsal.switchReady, true, 'the quiesced source rehearses to a switch go');

  const journal = journalFor(w.home);
  assert.equal(journal.receipt.backing, 'live-evidence', 'the journal records which backing admitted the run');
  assert.equal(journal.windowEvidence.switchReady, true);
  assert.equal(journal.windowEvidence.attempt, 1, 'bound to the current attempt');
  assert.equal(journal.windowEvidence.migratorSha, currentMigrator().sha256);
  assert.equal(fs.existsSync(journal.windowEvidence.file), true, 'the window receipt lives under the switch\'s own cutover dir');
  assert.ok(journal.windowEvidence.file.startsWith(SW.cutoverDir(w.home)), `the receipt is not in tmp: ${journal.windowEvidence.file}`);
  // The writers were stopped through the guarded exec before the source was re-read.
  assert.ok(out.execCalls.some((call) => call.join(' ') === `systemctl --user stop ${LEGACY.serviceUnit}`), `the legacy job was stopped: ${out.execCalls.map((c) => c.join(' ')).join(' | ')}`);
});

// ---- (c) a live-evidence receipt whose in-window rehearsal is red: nothing migrated, rollback -----

test('a red in-window rehearsal fails the switch before migrate, and --rollback restores the service state', async (t) => {
  // The source carries a file the manifest does not classify, so the quiesced rehearsal refuses.
  const w = world(t, { unclassified: true });
  const out = await run(t, w, { receipt: liveReceipt(t) });
  const result = await out.promise;

  assert.equal(result.exitCode, 1);
  assert.deepEqual(out.verbs, ['rehearse'], 'nothing was migrated: the migrate verb never ran');
  const rehearseStep = result.steps.find((step) => step.name === 'rehearse');
  assert.equal(rehearseStep.failed, true, 'the switch failed at the in-window step');
  assert.equal(result.steps.some((step) => step.name === 'migrate'), false, 'migrate was never reached');
  assert.ok(result.refusals.some((line) => line.includes('in-window rehearsal did not prove a switch go')), JSON.stringify(result.refusals));
  assert.ok(result.rollbackCommand.includes('--rollback'), 'the failure path prints the rollback command');
  const journal = journalFor(w.home);
  assert.equal(journal.windowEvidence.switchReady, false, 'the failing evidence is recorded for the report');

  // --rollback (no receipt needed) puts the machine's service state back: the in-window step stopped
  // the writers, so its own undo re-enables and starts the legacy job (the migrator never ran).
  const back = fakes(t, { verb: 'rollback' });
  const rolled = await SW.runSwitch({ ...back.deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: w.from });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.ok(back.execCalls.some((call) => call.join(' ') === `systemctl --user enable --now ${LEGACY.serviceUnit}`),
    `the legacy job is re-enabled and started: ${back.execCalls.map((c) => c.join(' ')).join(' | ')}`);
  assert.deepEqual(back.verbs, [], 'the migrator never ran, so its rollback is not called either');
  assert.equal(journalFor(w.home).state, 'rolled-back');
});

// ---- (d) retry after the rollback, with the source changed: the in-window rehearsal runs again -----

test('a retry after a rollback re-runs the in-window rehearsal and never replays the obsolete evidence', async (t) => {
  const w = world(t, { unclassified: true });
  const first = await run(t, w, { receipt: liveReceipt(t) });
  assert.equal((await first.promise).exitCode, 1, 'the first attempt fails the in-window rehearsal');
  assert.equal(first.rehearsals.length, 1);
  const failedEvidence = journalFor(w.home).windowEvidence;
  assert.equal(failedEvidence.switchReady, false);

  const back = fakes(t, { verb: 'rollback' });
  assert.equal((await SW.runSwitch({ ...back.deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: w.from })).exitCode, 0);

  // The operator changes the source (here: the stray file is gone) and retries. The window step re-runs
  // -- it does NOT trust the archived result -- so the new run goes green and migrates.
  fs.rmSync(path.join(w.from, 'data', 'weird-thing.bin'));
  const second = await run(t, w, { receipt: liveReceipt(t), now: () => 'T1' });
  const result = await second.promise;
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(second.rehearsals.length, 1, 'the rehearsal ran again in the new run');
  assert.deepEqual(second.verbs, ['rehearse', 'apply']);
  const evidence = journalFor(w.home).windowEvidence;
  assert.equal(evidence.switchReady, true, 'the fresh evidence is the new run\'s own');
  assert.equal(evidence.at, 'T1', 'bound to the new run, not the archived one');
  assert.notDeepEqual(evidence, failedEvidence, 'a fresh evidence object, never the archived one');
  // The file on disk was re-derived: it is this run's green go, not the archived red result.
  assert.equal(JSON.parse(fs.readFileSync(evidence.file, 'utf8')).go, true, 'the receipt was rewritten, not replayed');
  // The rolled-back journal was archived (with its own obsolete evidence) when the retry started.
  const archived = fs.readdirSync(path.dirname(SW.journalFile(w.home))).filter((name) => name.endsWith('.rolled-back'));
  assert.equal(archived.length, 1, 'the rolled-back journal is kept as history');
  const archivedJournal = JSON.parse(fs.readFileSync(path.join(path.dirname(SW.journalFile(w.home)), archived[0]), 'utf8'));
  assert.equal(archivedJournal.windowEvidence.switchReady, false, 'the archived evidence stays as it was');
});

// ---- (e) a retry after a crash AFTER migrate is done: no re-rehearsal ------------------------------

test('a retry after a crash past migrate does not re-run the in-window rehearsal', async (t) => {
  const w = world(t);
  // Crash on the switch's own `aux` step: the migrator has already run, and `aux` exists only in the
  // switch's step list (so the forwarded crash seam cannot fire inside the rehearsal's inner apply).
  const stop = new Error('stop-after:aux');
  const first = await run(t, w, { receipt: liveReceipt(t), crash: (name) => { if (name === 'aux') throw stop; } });
  await assert.rejects(first.promise, (error) => error === stop);
  assert.equal(first.rehearsals.length, 1, 'the first run rehearsed once');
  const afterCrash = journalFor(w.home);
  assert.ok(afterCrash.steps.find((step) => step.name === 'migrate' && step.state === 'done'), 'migrate completed before the crash');
  assert.equal(afterCrash.windowEvidence.attempt, 1);

  // The retry with the same receipt resumes: migrate is done, so the window step is skipped, not re-run.
  const second = await run(t, w, { receipt: liveReceipt(t), now: () => 'T1' });
  const result = await second.promise;
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(second.rehearsals, [], 'no second rehearsal: the evidence bound to the finished migrate stands');
  assert.deepEqual(second.verbs, [], 'the migrate step is already done, so the migrator is not called again');
  assert.deepEqual(result.steps.find((step) => step.name === 'rehearse').skipped, true);
  assert.deepEqual(journalFor(w.home).windowEvidence, afterCrash.windowEvidence, 'the recorded evidence is untouched');
});

// ---- (f) a not-live receipt (each criterion broken once) and a stale receipt are refused ----------

test('a not-live receipt is refused before preflight, naming the criterion it missed', async (t) => {
  const BREAKS = {
    liveWritesOnly: { liveWritesOnly: false },
    sourceChangedUnexplained: { sourceChangedUnexplained: ['data/mystery.json'] },
    'counts.verifyMismatches': { counts: { refusals: 1, verifyMismatches: 1 } },
    'counts.refusals': { counts: { refusals: 2 } },
    failed: { failed: ['apply'] },
    'apply.ok': { apply: { ok: false, exitCode: 1 } },
    'verify.ok': { verify: { ok: false, mismatches: 1, dbs: 1 } },
  };
  for (const [gap, broken] of Object.entries(BREAKS)) {
    const w = world(t);
    const out = await run(t, w, { receipt: liveReceipt(t, broken) });
    const result = await out.promise;
    assert.equal(result.exitCode, 1, `${gap}: refused`);
    assert.equal(result.receipt.backing, null, `${gap}: not a switch backing`);
    assert.deepEqual(result.steps, [], `${gap}: refused before any step`);
    assert.deepEqual(out.verbs, [], `${gap}: the migrator was never reached`);
    assert.equal(fs.existsSync(SW.journalFile(w.home)), false, `${gap}: nothing was written`);
    assert.ok(result.refusals.join('\n').includes(gap), `${gap}: the refusal names the criterion: ${result.refusals.join(' | ')}`);
  }
});

test('a stale receipt is refused, naming both hashes', async (t) => {
  const w = world(t);
  const staleSha = 'a'.repeat(64);
  const file = liveReceipt(t, { migrator: { package: 'fixture-migrator', version: '0.0.0', sha256: staleSha } });
  const out = await run(t, w, { receipt: file });
  const result = await out.promise;

  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.equal(result.receipt.stale, true);
  assert.ok(result.refusals.join('\n').includes(staleSha), 'names the receipt hash');
  assert.ok(result.refusals.join('\n').includes(currentMigrator().sha256), 'names this code\'s hash');
  assert.deepEqual(out.verbs, []);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false);
});

// ---- the dry run reports the backing --------------------------------------------------------------

test('--dry-run reports a live-evidence backing and that it would run an in-window rehearsal', async (t) => {
  const w = world(t);
  const out = await run(t, w, { receipt: liveReceipt(t), dryRun: true });
  const result = await out.promise;

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.backing, 'live-evidence');
  assert.ok(result.notes.some((line) => line.includes('would make this switch stop the writers and re-rehearse')), JSON.stringify(result.notes));
  assert.equal(out.verbs.includes('rehearse'), false, 'a dry run rehearses nothing');
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'a dry run writes no journal');
});

// ---- the CLI's own wiring of the live-evidence gate ------------------------------------------------
// The EFFECT sequence is driven through `runSwitch` above (deps-injected). The CLI is exercised on the
// two paths it can take hermetically: it must lift `--receipt` into the backing verdict (dry run), and
// it must refuse a not-live receipt before any effect. A full CLI `--apply` is deliberately NOT driven:
// the CLI is the one caller that wires the REAL exec/service manager and real HTTP probes, so
// its effect steps are not hermetic.

function cliCheckout(w) {
  const childProcess = require('node:child_process');
  childProcess.execFileSync('git', ['init', '-q'], { cwd: w.checkout });
  childProcess.execFileSync('git', ['add', '-A'], { cwd: w.checkout });
  childProcess.execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'x'], { cwd: w.checkout });
}

test('the CLI lifts a live-evidence --receipt, and --dry-run reports the backing and the in-window rehearsal it implies', async (t) => {
  const w = world(t);
  cliCheckout(w);
  const { main } = require('../bin/create-memda');
  const lines = [];
  const cliDeps = { fs, env: {}, log: (line) => lines.push(line), warn: () => {}, listProcesses: () => [] };
  const code = await main(
    ['switch', '--checkout', w.checkout, '--legacy-source', w.legacySource, '--home', w.home, '--from', w.from, '--port', '46532', '--receipt', liveReceipt(t), '--dry-run', '--json'],
    cliDeps,
  );
  assert.equal(code, 0, lines.join('\n'));
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(payload.receipt.ok, true, 'the flag reached runSwitch and the receipt is fresh');
  assert.equal(payload.receipt.backing, 'live-evidence');
  assert.ok(payload.notes.some((line) => line.includes('would make this switch stop the writers and re-rehearse')), JSON.stringify(payload.notes));
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'a dry run writes no journal');
});

test('the CLI refuses a not-live --apply before any effect (exit 1), naming the criterion', async (t) => {
  const w = world(t);
  const { main } = require('../bin/create-memda');
  const lines = [];
  const cliDeps = { fs, env: {}, log: (line) => lines.push(line), warn: () => {}, listProcesses: () => [] };
  const code = await main(
    ['switch', '--checkout', w.checkout, '--legacy-source', w.legacySource, '--home', w.home, '--port', '46533', '--receipt', liveReceipt(t, { liveWritesOnly: false }), '--real-home', '--apply', '--json'],
    cliDeps,
  );
  assert.equal(code, 1, lines.join('\n'));
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(payload.exitCode, 1);
  assert.equal(payload.receipt.backing, null, 'not a switch backing');
  assert.match(payload.refusals.join('\n'), /liveWritesOnly/, 'the CLI names the criterion the receipt missed');
  assert.deepEqual(payload.steps, [], 'refused before preflight');
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'nothing was written');
});
