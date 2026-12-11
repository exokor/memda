'use strict';

// @test-inputs: ../tools/privacy/scan.js ../tools/privacy/corpus-fp.js ../tools/privacy/policy.js ../tools/privacy/scan/parts/02-run-gitleaks/parts/02-staged-public.js

// The private-corpus fingerprint check (`corpus-fp`) is REGISTERED with the engine and its RUN
// is wired into the scan, in-process. Unit tier -- the engine's own scan() over a scratch tree, with
// a synthetic corpus built at run time under a temp XDG config directory.
//
// Why this file exists: tools/privacy/corpus-fp.js declared CHECK_ID = 'corpus-fp' but the engine's
// frozen id list was only ever re-frozen with `hashed-terms` and `shape`, so `--checks corpus-fp` was
// refused. Registration lives in tools/privacy/scan.js, mirroring those two.
//
// The RUN lives in the split section
// tools/privacy/scan/parts/02-run-gitleaks/parts/02-staged-public.js (scan()/scanFile()), beside the
// hashed-term and shape dispatch: scan() loads the corpus ONCE -- an ABSENT corpus is a no-op, exactly
// like the hashed-term check's absent private list, and a present-but-malformed corpus is unmeasured --
// and scanFile() dispatches it per file (block tier -> a finding; rank tier -> result.rank).
//
// EVERY value here is SYNTHETIC and built at run time: the corpus is a run of invented tokens, the key
// is derived from an invented seed, and the fingerprint document is produced through the module's own
// `fingerprints` API. No owner-authored text appears anywhere.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const CF = require('../tools/privacy/corpus-fp');
const SCAN = require('../tools/privacy/scan');
const { loadPolicy } = require('../tools/privacy/policy');

const ENGINE_ROOT = path.resolve(__dirname, '..');

// A deterministic, synthetic key: derived at run time from a fixed invented seed, never a real secret.
const KEY_HEX = crypto.createHash('sha256').update('corpus-fp-registration-seed').digest('hex');
const KEY = Buffer.from(KEY_HEX, 'hex');
const KEY_ID = crypto.createHash('sha256').update(KEY).digest('hex').slice(0, 8);

/** Synthetic tokens: an invented alphabet, disjoint from SIDE_WORDS so a "no overlap" text is exact. */
const CORPUS_WORDS = Array.from({ length: 240 }, (_, index) => `regcorp${index}`);
const SIDE_WORDS = Array.from({ length: 120 }, (_, index) => `regside${index}`);

/** Rightmost-min winnowing over a list of fingerprints, window CF.W (the builder's own rule). */
function winnow(fps) {
  const kept = new Set();
  for (let start = 0; start + CF.W <= fps.length; start += 1) {
    let best = start;
    for (let index = start + 1; index < start + CF.W; index += 1) if (fps[index] <= fps[best]) best = index;
    kept.add(fps[best]);
  }
  return kept;
}

/** The winnowed fingerprint document the private builder would write for the synthetic corpus. */
function corpusDoc() {
  const all = CF.fingerprints(CORPUS_WORDS.join(' '), KEY).map((shingle) => shingle.fp);
  const fps = [...new Set(winnow(all))].sort();
  return { schema: 1, k: CF.K, w: CF.W, keyId: KEY_ID, fps };
}

/** A scratch config home + tree; both removed after the test. */
function scratch(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-fp-reg-home-'));
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-fp-reg-tree-'));
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(tree, { recursive: true, force: true }); });
  return { home, tree };
}

/** Write `.corpus-fp.json` + `.corpus-key` under `<home>/ctm-memda/privacy/`. */
function writeCorpus(home, { raw = null, skipKey = false } = {}) {
  const dir = path.join(home, 'ctm-memda', 'privacy');
  fs.mkdirSync(dir, { recursive: true });
  if (!skipKey) fs.writeFileSync(path.join(dir, '.corpus-key'), `${KEY_HEX}\n`);
  fs.writeFileSync(path.join(dir, '.corpus-fp.json'), raw === null ? JSON.stringify(corpusDoc()) : raw);
}

/** Run the engine over `tree` with XDG_CONFIG_HOME pointed at `home`, restoring the env afterwards. */
async function runScan(t, { home, tree, checks }) {
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  t.after(() => { if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved; });
  const policy = loadPolicy({ toolsRoot: ENGINE_ROOT, dest: 'oss', genericOnly: true, homeDir: home, env: process.env });
  return SCAN.scan({ policy, source: { kind: 'tree', root: tree }, checks, env: process.env });
}

// ---------------------------------------------------------------------------------------------

test('the engine registers corpus-fp in its frozen id list', () => {
  assert.ok(SCAN.CHECK_IDS.includes('corpus-fp'), `CHECK_IDS is ${SCAN.CHECK_IDS.join(',')}`);
  assert.equal(CF.CHECK_ID, 'corpus-fp');
});

test('requesting `--checks corpus-fp` is accepted (no check-unknown refusal)', async (t) => {
  const { home, tree } = scratch(t);
  fs.writeFileSync(path.join(tree, 'notes.txt'), `${SIDE_WORDS.slice(0, 20).join(' ')}\n`);
  // Absent corpus: the run must not throw a ScanError('check-unknown').
  const report = await runScan(t, { home, tree, checks: ['corpus-fp'] });
  assert.ok(report.checks['corpus-fp'], 'the report carries a corpus-fp row');
});

test('with no corpus file the check does not refuse the scan (verdict unchanged)', async (t) => {
  const { home, tree } = scratch(t);
  fs.writeFileSync(path.join(tree, 'notes.txt'), `${CORPUS_WORDS.slice(0, 30).join(' ')}\n`);
  // No corpus file written: the corpus text in the tree is NOT reported, and nothing is unmeasured.
  const report = await runScan(t, { home, tree, checks: ['corpus-fp'] });
  assert.equal(report.checks['corpus-fp'].error, undefined, 'an absent corpus is a no-op, not unmeasured');
  assert.equal(report.verdict, 'generic-only', 'an absent corpus leaves the verdict where it was');
});

test('a synthetic corpus reports a file that contains its text, with path + line and no text', async (t) => {
  const { home, tree } = scratch(t);
  writeCorpus(home);
  // A long shared run is needed for a BLOCK-tier finding: `corpus-fp` reports a rank-tier (advisory)
  // hit for a lone matched shingle and only reaches `checks['corpus-fp'].findings` at run >= 2. The
  // winnowed set keeps roughly two fifths of a run's shingles, so 64 shared tokens (57 shingles) put
  // well over one matched shingle, clustered within the check's K, into the file.
  const run = CORPUS_WORDS.slice(0, 64);
  fs.writeFileSync(path.join(tree, 'notes.txt'), `${SIDE_WORDS.slice(0, 8).join(' ')}\n${run.join(' ')}\n`);

  const report = await runScan(t, { home, tree, checks: ['corpus-fp'] });

  const entry = report.checks['corpus-fp'];
  assert.equal(entry.verdict, 'leak', `expected a corpus hit\n${JSON.stringify(report)}`);
  const finding = entry.findings.find((row) => row.path === 'notes.txt');
  assert.ok(finding, 'the carrier is reported');
  assert.equal(finding.rule, 'corpus-fp:corpus-fp');
  assert.equal(finding.severity, 'error');
  assert.equal(typeof finding.line, 'number');
  assert.equal(JSON.stringify(report).includes('regcorp'), false, 'no report field carries the matched text');
});

test('a present-but-malformed corpus leaves the check unmeasured (never a clean pass)', async (t) => {
  const { home, tree } = scratch(t);
  writeCorpus(home, { raw: 'not json at all' });
  fs.writeFileSync(path.join(tree, 'notes.txt'), `${SIDE_WORDS.slice(0, 20).join(' ')}\n`);

  const report = await runScan(t, { home, tree, checks: ['corpus-fp'] });

  assert.equal(report.checks['corpus-fp'].verdict, 'unmeasured', 'a malformed corpus is never read as clean');
  assert.equal(report.verdict, 'unmeasured');
});

test('a corpus whose key file is missing is a no-op (absent, not a refusal)', async (t) => {
  const { home, tree } = scratch(t);
  writeCorpus(home, { skipKey: true }); // the fingerprint file is there; the key beside it is not
  fs.writeFileSync(path.join(tree, 'notes.txt'), `${CORPUS_WORDS.slice(0, 64).join(' ')}\n`);

  const report = await runScan(t, { home, tree, checks: ['corpus-fp'] });

  // corpus-fp.js:157 returns reason 'absent' when the key file is gone, exactly like a missing
  // fingerprint file -- the no-op arm, never the unmeasured one.
  assert.equal(report.checks['corpus-fp'].error, undefined, 'a missing key is "absent", a no-op');
  assert.equal(report.checks['corpus-fp'].findings.length, 0);
  assert.equal(report.verdict, 'generic-only');
});

test('a corpus whose keyId does not match the key is unmeasured (never a clean pass)', async (t) => {
  const { home, tree } = scratch(t);
  writeCorpus(home, { raw: JSON.stringify({ ...corpusDoc(), keyId: '00000000' }) });
  fs.writeFileSync(path.join(tree, 'notes.txt'), `${CORPUS_WORDS.slice(0, 64).join(' ')}\n`);

  const report = await runScan(t, { home, tree, checks: ['corpus-fp'] });

  // corpus-fp.js:163 returns reason 'key-mismatch' -- the check cannot trust the corpus, so unmeasured.
  assert.equal(report.checks['corpus-fp'].verdict, 'unmeasured', 'a key mismatch is never read as clean');
  assert.equal(report.verdict, 'unmeasured');
});
