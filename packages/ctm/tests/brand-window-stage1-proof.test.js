'use strict';

// THE STAGE-1 SCRATCH PROOF RUNNER, unit tier. The lib is imported DIRECTLY and every probe is injected or read from
// a fixture directory under os.tmpdir(): NO instance is started, NO port is dialled, NO machine is paired, NO
// window is opened, and no real data home is touched. process.env is left untouched by construction,
// so the file classifies as unit tier.
//
// THE INVARIANT THIS FILE EXISTS FOR: an assertion that cannot be EVALUATED is `ok: false` with the
// reason named -- never skipped, never optimistically true. Every fail-closed case below is written so
// it FAILS if its guard is removed from lib/brand-window-stage1-proof.js.
//
// FIXTURES ARE INVENTED: `a`.repeat(40) is a made-up commit id, the brand spellings are `brand-a` /
// `brand-b`, and every path is under os.tmpdir() or an `/invented/...` literal. No real hostname,
// person, company term or session id.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  A7_REQUIRED,
  ASSERTION_IDS,
  RECEIPT_RELATIVE_PATH,
  buildReceipt,
  observationPathFor,
  readObservationDocument,
  realHomePaths,
  receiptPath,
  runStage1Proof,
  scratchProblems,
  writeReceiptAtomic,
} = require('../lib/brand-window-stage1-proof');

const {
  main,
  parseArgs,
  USAGE,
  EXIT_PASS,
  EXIT_FAIL,
  EXIT_USAGE,
} = require('../bin/brand-window-stage1-proof');

const SHA = 'a'.repeat(40);
const FAKE_HOME = '/invented/home';

/** A fresh temp directory per test (never in-tree). */
function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stage1-proof-'));
}

/** An invented HOME whose real data home directories actually exist, so the refusal is the real-home
 *  fence and not a missing path. */
function fakeHome() {
  const home = tmpRoot();
  for (const real of realHomePaths({ home })) fs.mkdirSync(real, { recursive: true });
  return home;
}

/** The all-green observation document: every A1-A7 fact is what the check expects. */
function passingObservation() {
  return {
    schema: 'brand-window-stage1-proof-observations/1',
    scratchRoot: '/invented/scratch',
    ports: { ctm: 41111, memda: 41112 },
    assertions: {
      A1: {
        accepted: true,
        refusedClosed: true,
        refusalStatus: 409,
        refusal: { error: 'brand_not_in_family', mine: 'brand-a', theirs: 'brand-b' },
        reachedReasonRing: true,
      },
      A2: { comparedBytes: 2048, diffBytes: 0 },
      A3: { status: 401, reportedStatus: 401, reportedAsBrandMismatch: false },
      A4: { foreignRowsInEnumeratedColumns: 3, foreignRowsInNormalisableColumns: 0 },
      A5: { injectedNormalisableDetected: true, injectedCollisionReported: true, silentlyDeduped: false },
      A6: { refusalCode: 'key_collision', exitCode: 1, renamedDestinationExists: false },
      A7: {
        envRestored: true,
        dbHandlesClosed: true,
        closeDbBeforeInitDb: true,
        readonlyJournalModeUnchanged: true,
        childProcessTestInIntegrationTier: true,
        refusesNonDevPort: true,
        refusesRealHome: true,
      },
    },
  };
}

/** Write an observation document into a scratch fixture dir the way the stage-1 harness would. */
function writeObservations(scratchDir, observation) {
  const file = observationPathFor(scratchDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(observation, null, 2)}\n`);
  return file;
}

/** Captured stdout/stderr for `main`. */
function capture() {
  const out = { data: '', write(chunk) { this.data += String(chunk); } };
  const err = { data: '', write(chunk) { this.data += String(chunk); } };
  return { out, err, outText: () => out.data, errText: () => err.data };
}

/** The receipt JSON, read back from a repo fixture dir. */
function readReceipt(repoDir) {
  return JSON.parse(fs.readFileSync(path.join(repoDir, RECEIPT_RELATIVE_PATH), 'utf8'));
}

/** Every file under `root`, relative and sorted (for the write-scope assertion). */
function listFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(path.relative(root, full));
    }
  };
  walk(root);
  return found.sort();
}

// ── the runner shape ────────────────────────────────────────────────────────────────────────────

test('the seven ids are fixed, in a fixed order', () => {
  assert.deepEqual([...ASSERTION_IDS], ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']);
});

test('a fully-passing injected run is ok:true with one row per A1-A7, in order', async () => {
  const probes = Object.fromEntries(ASSERTION_IDS.map((id) => [id, () => ({ ok: true, detail: `${id} green` })]));
  const result = await runStage1Proof({ scratchRoot: '/invented/scratch', baseCommit: SHA, probes, now: () => '2026-11-18T00:00:00.000Z' });
  assert.equal(result.ok, true);
  assert.equal(result.baseCommit, SHA);
  assert.equal(result.at, '2026-11-18T00:00:00.000Z');
  assert.deepEqual(result.assertions.map((row) => row.id), [...ASSERTION_IDS]);
  assert.deepEqual(result.assertions.map((row) => row.ok), ASSERTION_IDS.map(() => true));
});

test('a fully-passing OBSERVATION document is ok:true (no probes injected)', async () => {
  const scratch = tmpRoot();
  writeObservations(scratch, passingObservation());
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => '2026-11-18T00:00:00.000Z' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.assertions.map((row) => row.id), [...ASSERTION_IDS]);
  for (const row of result.assertions) assert.equal(row.ok, true, `${row.id}: ${row.detail}`);
});

test('one failing assertion is ok:false on that row and on the whole run', async () => {
  const probes = {
    A2: () => ({ ok: false, detail: 'A2: the open-window traffic differs from base by 4 byte(s)' }),
  };
  const result = await runStage1Proof({ scratchRoot: '/invented/scratch', baseCommit: SHA, probes, now: () => 'x' });
  assert.equal(result.ok, false);
  const row = result.assertions.find((entry) => entry.id === 'A2');
  assert.equal(row.ok, false);
  assert.match(row.detail, /differs from base by 4 byte/);
});

test('EVERY failing assertion is named, not only the first', async () => {
  // A green document supplies the four assertions this case does not override.
  const scratch = tmpRoot();
  writeObservations(scratch, passingObservation());
  const probes = {
    A1: () => ({ ok: false, detail: 'A1: no 409 while closed' }),
    A5: () => ({ ok: false, detail: 'A5: the injected normalisable row was not detected' }),
    A6: () => ({ ok: false, detail: 'A6: no key_collision refusal' }),
  };
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, probes, now: () => 'x' });
  assert.equal(result.ok, false);
  const failed = result.assertions.filter((row) => !row.ok).map((row) => row.id);
  assert.deepEqual(failed, ['A1', 'A5', 'A6']);
  assert.equal(result.assertions.length, ASSERTION_IDS.length, 'no row is dropped when another fails');
});

test('a probe that throws is ok:false with a named reason, never omitted', async () => {
  const probes = {
    A3: () => { throw new Error('the scratch transport was unreachable'); },
  };
  const result = await runStage1Proof({ scratchRoot: '/invented/scratch', baseCommit: SHA, probes, now: () => 'x' });
  const row = result.assertions.find((entry) => entry.id === 'A3');
  assert.equal(row.ok, false);
  assert.match(row.detail, /could not be evaluated/);
  assert.match(row.detail, /the scratch transport was unreachable/);
});

test('a probe with no boolean verdict is ok:false, never a pass', async () => {
  const probes = { A4: () => undefined };
  const result = await runStage1Proof({ scratchRoot: '/invented/scratch', baseCommit: SHA, probes, now: () => 'x' });
  const row = result.assertions.find((entry) => entry.id === 'A4');
  assert.equal(row.ok, false);
  assert.match(row.detail, /no boolean verdict/);
});

test('a missing observation document makes every assertion ok:false with a named reason', async () => {
  const scratch = tmpRoot(); // no observations.json written
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  assert.equal(result.ok, false);
  assert.deepEqual(result.assertions.map((row) => row.id), [...ASSERTION_IDS]);
  for (const row of result.assertions) {
    assert.equal(row.ok, false, `${row.id} is not established`);
    assert.match(row.detail, /no stage-1 observation document exists/);
  }
});

test('an unreadable observation document is named, not treated as a pass', async () => {
  const scratch = tmpRoot();
  const file = observationPathFor(scratch);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ this is not json');
  const read = await readObservationDocument(file);
  assert.equal(read.ok, false);
  assert.match(read.reason, /not valid JSON/);
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  assert.equal(result.ok, false);
  for (const row of result.assertions) assert.match(row.detail, /not valid JSON/);
});

test('an assertion whose facts are missing from the document is ok:false, named', async () => {
  const observation = passingObservation();
  delete observation.assertions.A6;
  const scratch = tmpRoot();
  writeObservations(scratch, observation);
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  assert.equal(result.ok, false);
  const row = result.assertions.find((entry) => entry.id === 'A6');
  assert.equal(row.ok, false);
  assert.match(row.detail, /carries no A6 facts/);
});

// ── the seven criteria, one failure each ────────────────────────────────────────────────────────

test('A1 refuses when the closed-window refusal is not a 409 carrying {error, mine, theirs}', async () => {
  const observation = passingObservation();
  observation.assertions.A1.refusalStatus = 403;
  delete observation.assertions.A1.refusal.theirs;
  const scratch = tmpRoot();
  writeObservations(scratch, observation);
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  const row = result.assertions.find((entry) => entry.id === 'A1');
  assert.equal(row.ok, false);
  assert.match(row.detail, /not a 409/);
  assert.match(row.detail, /carries no theirs/);
});

test('A2 refuses on any byte difference and on a comparison that never happened', async () => {
  for (const [facts, expected] of [
    [{ comparedBytes: 100, diffBytes: 1 }, /differs from base/],
    [{ comparedBytes: 0, diffBytes: 0 }, /no byte-for-byte comparison/],
  ]) {
    const observation = passingObservation();
    observation.assertions.A2 = facts;
    const scratch = tmpRoot();
    writeObservations(scratch, observation);
    const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
    const row = result.assertions.find((entry) => entry.id === 'A2');
    assert.equal(row.ok, false);
    assert.match(row.detail, expected);
  }
});

test('A3 refuses when a brand-less non-2xx is read as a brand mismatch or not as its own status', async () => {
  const observation = passingObservation();
  observation.assertions.A3.reportedAsBrandMismatch = true;
  observation.assertions.A3.reportedStatus = 0;
  const scratch = tmpRoot();
  writeObservations(scratch, observation);
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  const row = result.assertions.find((entry) => entry.id === 'A3');
  assert.equal(row.ok, false);
  assert.match(row.detail, /classified as a brand mismatch/);
});

test('A4 refuses a foreign-spelling row in a normalisable column', async () => {
  const observation = passingObservation();
  observation.assertions.A4.foreignRowsInNormalisableColumns = 1;
  const scratch = tmpRoot();
  writeObservations(scratch, observation);
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  const row = result.assertions.find((entry) => entry.id === 'A4');
  assert.equal(row.ok, false);
  assert.match(row.detail, /normalisable columns/);
});

test('A5 refuses when the proof cannot fail (undetected injection or silent dedupe)', async () => {
  const observation = passingObservation();
  observation.assertions.A5.injectedNormalisableDetected = false;
  observation.assertions.A5.silentlyDeduped = true;
  const scratch = tmpRoot();
  writeObservations(scratch, observation);
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  const row = result.assertions.find((entry) => entry.id === 'A5');
  assert.equal(row.ok, false);
  assert.match(row.detail, /was not detected/);
  assert.match(row.detail, /silently deduped/);
});

test('A6 refuses without a named key_collision, a non-zero exit, or no renamed destination', async () => {
  const observation = passingObservation();
  observation.assertions.A6.refusalCode = 'sqlite_error';
  observation.assertions.A6.exitCode = 0;
  observation.assertions.A6.renamedDestinationExists = true;
  const scratch = tmpRoot();
  writeObservations(scratch, observation);
  const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
  const row = result.assertions.find((entry) => entry.id === 'A6');
  assert.equal(row.ok, false);
  assert.match(row.detail, /key_collision refusal/);
  assert.match(row.detail, /did not exit non-zero/);
  assert.match(row.detail, /renamed destination file was written/);
});

test('A7 refuses when any single hygiene fact is not established', async () => {
  for (const key of A7_REQUIRED) {
    const observation = passingObservation();
    observation.assertions.A7[key] = false;
    const scratch = tmpRoot();
    writeObservations(scratch, observation);
    const result = await runStage1Proof({ scratchRoot: scratch, baseCommit: SHA, now: () => 'x' });
    const row = result.assertions.find((entry) => entry.id === 'A7');
    assert.equal(row.ok, false, `A7 must refuse when ${key} is false`);
    assert.match(row.detail, new RegExp(`${key} is not established`));
  }
});

// ── the receipt shape ───────────────────────────────────────────────────────────────────────────

test('buildReceipt forces the fixed interface shape: exactly A1-A7, in order, ok the AND of them', () => {
  const built = buildReceipt({ at: '2026-11-18T00:00:00.000Z', baseCommit: SHA, assertions: [{ id: 'A3', ok: false, detail: 'nope' }] });
  assert.deepEqual(Object.keys(built), ['ok', 'at', 'baseCommit', 'assertions']);
  assert.deepEqual(built.assertions.map((row) => row.id), [...ASSERTION_IDS]);
  // A row the caller did not supply is forced to ok:false (fail-closed), never dropped; A3's own
  // false therefore makes every row false.
  assert.deepEqual(built.assertions.map((row) => row.ok), ASSERTION_IDS.map(() => false));
  assert.match(built.assertions.find((row) => row.id === 'A1').detail, /was not evaluated/);
  assert.equal(built.ok, false);
  assert.equal(built.baseCommit, SHA);
});

test('buildReceipt is ok:true only when every one of A1-A7 is supplied and true', () => {
  const built = buildReceipt({ at: 't', baseCommit: SHA, assertions: ASSERTION_IDS.map((id) => ({ id, ok: true, detail: 'green' })) });
  assert.equal(built.ok, true);
  assert.deepEqual(built.assertions.map((row) => row.ok), ASSERTION_IDS.map(() => true));
});

test('receiptPath and observationPathFor place the artefacts by the fixed relative paths', () => {
  assert.equal(receiptPath('/invented/repo'), path.join('/invented/repo', RECEIPT_RELATIVE_PATH));
  assert.equal(RECEIPT_RELATIVE_PATH, path.join('.memda', 'receipts', 'brand-window-stage1-proof.json'));
  assert.equal(observationPathFor('/invented/scratch'), path.join('/invented/scratch', 'stage1-proof', 'observations.json'));
});

// ── the atomic write ────────────────────────────────────────────────────────────────────

test('the receipt is written to a sibling temp and renamed, so no reader sees a partial file', async () => {
  const file = path.join('/invented/repo', RECEIPT_RELATIVE_PATH);
  const ops = [];
  const store = new Map();
  const io = {
    mkdir: async (dir) => { ops.push({ op: 'mkdir', dir }); },
    writeFile: async (target, data) => {
      ops.push({ op: 'write', target, finalPresentWhileWriting: store.has(file) });
      store.set(target, data);
    },
    rename: async (from, to) => {
      ops.push({ op: 'rename', from, to });
      const data = store.get(from);
      store.delete(from);
      store.set(to, data);
    },
  };
  const receipt = { ok: true, at: '2026-11-18T00:00:00.000Z', baseCommit: SHA, assertions: [] };
  const written = await writeReceiptAtomic(receipt, file, io);

  assert.equal(written, file);
  assert.equal(ops[0].op, 'mkdir');
  const writeOp = ops.find((entry) => entry.op === 'write');
  const renameOp = ops.find((entry) => entry.op === 'rename');
  assert.notEqual(writeOp.target, file, 'content is written to a temp path, never the final path');
  assert.equal(writeOp.finalPresentWhileWriting, false, 'the final path is absent while the temp is written');
  assert.equal(renameOp.from, writeOp.target, 'the rename moves the very file that was written');
  assert.equal(renameOp.to, file);
  assert.ok(store.has(file), 'the final path exists after the rename');
  assert.equal(store.size, 1, 'no leftover temp file');
  assert.deepEqual(JSON.parse(store.get(file)), receipt);
});

test('the real writer leaves a complete receipt and no temp file behind', async () => {
  const repo = tmpRoot();
  const receipt = await runStage1Proof({ scratchRoot: repo, baseCommit: SHA, now: () => '2026-11-18T00:00:00.000Z' });
  await writeReceiptAtomic(receipt, path.join(repo, RECEIPT_RELATIVE_PATH));
  const text = fs.readFileSync(path.join(repo, RECEIPT_RELATIVE_PATH), 'utf8');
  assert.equal(JSON.parse(text).baseCommit, SHA);
  const leftovers = listFiles(repo).filter((rel) => rel.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

// ── the scratch fence and the real-home refusal ─────────────────────────────────────────────────

test('scratchProblems: a missing / non-directory / real-home scratch path is refused', async () => {
  const missing = path.join(tmpRoot(), 'does-not-exist');
  assert.match((await scratchProblems(missing))[0], /could not be read/);

  const file = path.join(tmpRoot(), 'a-file');
  fs.writeFileSync(file, 'x');
  assert.match((await scratchProblems(file))[0], /is not a directory/);

  const home = fakeHome();
  for (const real of realHomePaths({ home })) {
    const problems = await scratchProblems(real, { home });
    assert.ok(problems.some((problem) => /real data home/.test(problem)), `${real} is refused`);
  }
  // A real home reached by a nested existing path is refused the same way.
  const nested = path.join(home, '.memda', 'soak');
  fs.mkdirSync(nested, { recursive: true });
  assert.ok((await scratchProblems(nested, { home })).some((problem) => /real data home/.test(problem)));

  const ok = tmpRoot();
  assert.deepEqual(await scratchProblems(ok), []);
});

// ── the CLI ────────────────────────────────────────────────

test('--help names every flag', () => {
  for (const flag of ['--scratch', '--base-commit', '--repo', '--json', '--help']) {
    assert.ok(USAGE.includes(flag), `USAGE names ${flag}`);
  }
});

test('every flag is honoured by parseArgs', () => {
  assert.deepEqual(
    parseArgs(['--scratch', '/s', '--base-commit', SHA, '--repo', '/r', '--json']),
    { scratch: '/s', baseCommit: SHA, repo: '/r', json: true, help: false }
  );
  assert.deepEqual(parseArgs([`--scratch=/s`, `--base-commit=${SHA}`, '--repo=/r']), { scratch: '/s', baseCommit: SHA, repo: '/r', json: false, help: false });
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--scratch']), /needs a value/);
});

test('--help prints the usage and exits 0', async () => {
  const cap = capture();
  const code = await main(['--help'], { out: cap.out, err: cap.err });
  assert.equal(code, EXIT_PASS);
  assert.ok(cap.outText().includes('--scratch'));
  assert.equal(cap.errText(), '');
});

test('a fully-passing run exits 0 and writes the receipt with ok:true and A1-A7 in order', async () => {
  const repo = tmpRoot();
  const scratch = tmpRoot();
  writeObservations(scratch, passingObservation());
  const cap = capture();
  const code = await main(['--scratch', scratch, '--base-commit', SHA, '--repo', repo], { out: cap.out, err: cap.err, home: FAKE_HOME });
  assert.equal(code, EXIT_PASS, cap.errText());
  const receipt = readReceipt(repo);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.baseCommit, SHA);
  assert.ok(!Number.isNaN(Date.parse(receipt.at)), 'at is an ISO timestamp');
  assert.deepEqual(receipt.assertions.map((row) => row.id), [...ASSERTION_IDS]);
  assert.deepEqual(receipt.assertions.map((row) => row.ok), ASSERTION_IDS.map(() => true));
});

test('one failing assertion exits 1, sets ok:false, and names every failure in the receipt', async () => {
  const repo = tmpRoot();
  const scratch = tmpRoot();
  const observation = passingObservation();
  observation.assertions.A2.diffBytes = 7;
  observation.assertions.A4.foreignRowsInNormalisableColumns = 2;
  writeObservations(scratch, observation);
  const cap = capture();
  const code = await main(['--scratch', scratch, '--base-commit', SHA, '--repo', repo], { out: cap.out, err: cap.err, home: FAKE_HOME });
  assert.equal(code, EXIT_FAIL);
  const receipt = readReceipt(repo);
  assert.equal(receipt.ok, false);
  const failed = receipt.assertions.filter((row) => !row.ok).map((row) => row.id);
  assert.deepEqual(failed, ['A2', 'A4'], 'both failures are named, not just the first');
  assert.match(cap.errText(), /failed: A2:/);
  assert.match(cap.errText(), /failed: A4:/);
});

test('--json prints the raw receipt object', async () => {
  const repo = tmpRoot();
  const scratch = tmpRoot();
  writeObservations(scratch, passingObservation());
  const cap = capture();
  const code = await main(['--scratch', scratch, '--base-commit', SHA, '--repo', repo, '--json'], { out: cap.out, err: cap.err, home: FAKE_HOME });
  assert.equal(code, EXIT_PASS);
  const printed = JSON.parse(cap.outText());
  assert.deepEqual(printed, readReceipt(repo));
});

test('a missing or non-40-hex --base-commit exits 2 and writes no receipt', async () => {
  for (const args of [
    ['--scratch', '/invented/scratch'],
    ['--scratch', '/invented/scratch', '--base-commit', 'abc123'],
    ['--scratch', '/invented/scratch', '--base-commit', SHA.slice(0, 12)],
  ]) {
    const repo = tmpRoot();
    const cap = capture();
    const code = await main([...args, '--repo', repo], { out: cap.out, err: cap.err, home: FAKE_HOME });
    assert.equal(code, EXIT_USAGE, `args ${JSON.stringify(args)}`);
    assert.equal(fs.existsSync(path.join(repo, RECEIPT_RELATIVE_PATH)), false, 'no receipt for bad input');
  }
});

test('an unreadable --scratch path exits 2 and writes no receipt', async () => {
  const repo = tmpRoot();
  const cap = capture();
  const missing = path.join(tmpRoot(), 'nope');
  const code = await main(['--scratch', missing, '--base-commit', SHA, '--repo', repo], { out: cap.out, err: cap.err, home: FAKE_HOME });
  assert.equal(code, EXIT_USAGE);
  assert.match(cap.errText(), /could not be read/);
  assert.equal(fs.existsSync(path.join(repo, RECEIPT_RELATIVE_PATH)), false);
});

test('a --scratch inside a real data home exits 2 and writes no receipt', async () => {
  const repo = tmpRoot();
  const cap = capture();
  const home = fakeHome();
  const real = realHomePaths({ home })[0];
  const code = await main(['--scratch', real, '--base-commit', SHA, '--repo', repo], { out: cap.out, err: cap.err, home });
  assert.equal(code, EXIT_USAGE);
  assert.match(cap.errText(), /real data home/);
  assert.equal(fs.existsSync(path.join(repo, RECEIPT_RELATIVE_PATH)), false);
});

test('an unknown flag exits 2 before anything is read', async () => {
  const repo = tmpRoot();
  const cap = capture();
  const code = await main(['--wat', '--repo', repo], { out: cap.out, err: cap.err, home: FAKE_HOME });
  assert.equal(code, EXIT_USAGE);
  assert.equal(fs.existsSync(path.join(repo, RECEIPT_RELATIVE_PATH)), false);
});

test('the runner writes only the receipt, never into the scratch instance or elsewhere', async () => {
  const repo = tmpRoot();
  const scratch = tmpRoot();
  writeObservations(scratch, passingObservation());
  const scratchBefore = listFiles(scratch);
  const cap = capture();
  const code = await main(['--scratch', scratch, '--base-commit', SHA, '--repo', repo], { out: cap.out, err: cap.err, home: FAKE_HOME });
  assert.equal(code, EXIT_PASS, cap.errText());
  assert.deepEqual(listFiles(repo), [RECEIPT_RELATIVE_PATH], 'the only file written under the repo is the receipt');
  assert.deepEqual(listFiles(scratch), scratchBefore, 'nothing is written into the scratch instance');
});
