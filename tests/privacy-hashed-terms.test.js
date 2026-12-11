'use strict';

// The committed hashed-term list, in-process. Unit tier -- the
// normaliser, the n-gram window hashing, the loader's fail-closed validation and the value-free
// findings, all against a scratch term file. The end-to-end run through `cli.js scan --staged` (a
// fixture git repo, a child process) lives in tests-integration/privacy-hashed-terms-staged.test.js.
//
// EVERY value here is SYNTHETIC: the whole point of the module is that a real company term, its
// abbreviation and the owner's machine label never appear in the public tree, so this file must not
// spell one either. The example terms are invented ("zebracorp", "zc mac") and match nothing real.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HT = require('../tools/privacy/hashed-terms');

/** A scratch term file and a scratch phrase file; both are removed after the test. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hashed-terms-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataFile = path.join(root, 'hashed-terms.json');
  return {
    root,
    dataFile,
    phrasesFile(name, lines) {
      const file = path.join(root, name);
      fs.writeFileSync(file, `${lines.join('\n')}\n`);
      return file;
    },
  };
}

/** Seed `phrases` into a fresh list and return the loaded index. */
function seeded(fx, phrases, klass = 'company') {
  const result = HT.addPhrases({ dataPath: fx.dataFile, klass, phrases });
  return { result, loaded: HT.loadIndex({ dataPath: fx.dataFile }) };
}

test('tokensOf: fold (NFKC + confusables), lower-case, split on non-alphanumerics', () => {
  // The three spellings a file might carry of ONE two-token phrase reduce to the same token run.
  assert.deepEqual(HT.tokensOf('ZebraCorp-Mac'), ['zebracorp', 'mac']);
  assert.deepEqual(HT.tokensOf('zebracorp_mac'), ['zebracorp', 'mac']);
  assert.deepEqual(HT.tokensOf('Zebra  Corp\tMac'), ['zebra', 'corp', 'mac']);
  // A full-width confusable folds through the TR39 table before the split.
  assert.deepEqual(HT.tokensOf('ＺｅｂｒａＣｏｒｐ'), ['zebracorp']);
  assert.deepEqual(HT.tokensOf(''), []);
  assert.deepEqual(HT.tokensOf(undefined), []);
});

test('windowForms: a one-token window has ONE form; a longer one has joined and concatenated', () => {
  assert.deepEqual(HT.windowForms(['zebracorp']), ['zebracorp']);
  assert.deepEqual(HT.windowForms(['zc', 'mac']), ['zc mac', 'zcmac']);
  assert.deepEqual(HT.windowForms(['a', 'b', 'c']), ['a b c', 'abc']);
});

test('addPhrases: one id per phrase, both spellings stored, duplicates and oversize skipped', (t) => {
  const fx = scratch(t);
  const { result, loaded } = seeded(fx, ['zebracorp', 'zc mac', 'zc mac', 'a b c d', '   ']);
  // two digest rows for "zc mac" (joined + concatenated) and one for "zebracorp" (the forms coincide)
  assert.equal(result.added, 3);
  assert.equal(result.skipped, 2, 'the 4-token phrase and the blank line are skipped');
  assert.deepEqual([...new Set(loaded.terms.map((term) => term.id))].sort(), ['c1', 'c2']);
  assert.deepEqual([...new Set(loaded.terms.map((term) => term.ngram))].sort(), [1, 2]);
  // a term VALUE never reaches the file: only id/class/sha256/ngram keys exist
  for (const term of loaded.terms) assert.deepEqual(Object.keys(term).sort(), ['class', 'id', 'ngram', 'sha256']);
  for (const term of loaded.terms) assert.match(term.sha256, /^[0-9a-f]{64}$/);
  // a second identical run adds nothing (the digests are already known)
  assert.equal(HT.addPhrases({ dataPath: fx.dataFile, phrases: ['zebracorp'] }).added, 0);
});

test('the digest is sha256(salt + form): the same phrase seeded twice with one salt is stable', (t) => {
  const fx = scratch(t);
  const { loaded } = seeded(fx, ['zebracorp']);
  assert.equal(loaded.terms.length, 1);
  const expected = HT.digestOf(loaded.salt, 'zebracorp');
  assert.equal(loaded.terms[0].sha256, expected);
  assert.match(loaded.salt, /^[0-9a-f]{16,}$/);
});

test('scanText: mixed case and separators hit; the finding is value-free (id + digest only)', (t) => {
  const fx = scratch(t);
  const { loaded } = seeded(fx, ['zebracorp', 'zc mac']);
  const text = [
    'nothing here',
    'a line with ZebraCorp-Mac in it', // the one-token name, hit through the 1-gram entry (c1)
    'a line with ZC-MAC in it',        // the two-token phrase, hit through the 2-gram entry (c2)
    'a line with ZCMAC in it',         // the same phrase written as one identifier (concat form)
  ].join('\n');
  const findings = HT.scanText(text, loaded);
  assert.deepEqual(findings.map((finding) => [finding.line, finding.termId]),
    [[2, 'c1'], [3, 'c2'], [4, 'c2']]);
  for (const finding of findings) {
    // Every finding is redacted: no key holds the matched text, only the opaque id and a digest.
    assert.deepEqual(Object.keys(finding).sort(),
      ['class', 'line', 'rule', 'termId', 'valueSha256', 'valueSha8'].sort());
    assert.equal(finding.rule, 'hashed-company-term');
    assert.equal(finding.class, 'company');
    assert.match(finding.valueSha8, /^[0-9a-f]{8}$/);
    assert.equal(finding.valueSha8, finding.valueSha256.slice(0, 8));
    assert.ok(!JSON.stringify(finding).toLowerCase().includes('zebracorp'), 'no finding prints the term');
  }
});

test('false-positive safety: an n-gram-only abbreviation never fires on a date or `dd`', (t) => {
  // The abbreviation is seeded ONLY together with the machine word: a date, a shell command and a
  // bare abbreviation in ordinary prose must all stay clean.
  const fx = scratch(t);
  const { loaded } = seeded(fx, ['zc mac']);
  const clean = [
    'released 2026-12-05 to everyone',
    'run: dd if=/dev/zero of=disk.img bs=1m',
    'the zc project and the mac project are separate',
    'a bare zc token on its own line',
  ].join('\n');
  assert.deepEqual(HT.scanText(clean, loaded), [], 'none of these may fire');
  // The company spelling of the same tokens still fires.
  assert.equal(HT.scanText('zc-mac', loaded).length, 1);
  assert.equal(HT.scanText('ZCMAC', loaded).length, 1);
});

test('loadIndex fails closed on a malformed list, naming no value it holds', (t) => {
  const fx = scratch(t);
  const cases = [
    ['not json at all', /not valid JSON/],
    [JSON.stringify({ version: 2, salt: 'a'.repeat(32), terms: [] }), /version 2; expected 1/],
    [JSON.stringify({ version: 1, terms: [] }), /needs a lowercase-hex salt/],
    [JSON.stringify({ version: 1, salt: 'a'.repeat(32) }), /has no terms array/],
    [JSON.stringify({ version: 1, salt: 'a'.repeat(32), terms: [{ id: 'c1' }] }), /term without a class/],
    [JSON.stringify({ version: 1, salt: 'a'.repeat(32), terms: [{ class: 'company', sha256: 'a'.repeat(64), ngram: 1 }] }), /term without an id/],
    [JSON.stringify({ version: 1, salt: 'a'.repeat(32), terms: [{ id: 'c1', class: 'company' }] }), /term whose sha256 is not 64 lowercase hex/],
    [JSON.stringify({ version: 1, salt: 'a'.repeat(32), terms: [{ id: 'c1', class: 'company', sha256: 'a'.repeat(64), ngram: 4 }] }), /ngram is not 1\.\.3/],
  ];
  for (const [text, pattern] of cases) {
    fs.writeFileSync(fx.dataFile, text);
    assert.throws(() => HT.loadIndex({ dataPath: fx.dataFile }), (error) => {
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes('zebracorp'), 'the refusal never names a term');
      return true;
    });
  }
  // A list that is not there is unmeasured, never a quiet pass.
  assert.throws(() => HT.loadIndex({ dataPath: path.join(fx.root, 'absent.json') }), /could not be read/);
});

test('addPhrases writes a schema-1 document and never writes a phrase in the clear', (t) => {
  const fx = scratch(t);
  seeded(fx, ['zebracorp', 'zc mac']);
  const written = fs.readFileSync(fx.dataFile, 'utf8');
  assert.equal(written.includes('zebracorp'), false, 'the phrase file is not copied into the list');
  assert.equal(written.includes('zcmac'), false, 'neither is the concatenated form');
  const doc = JSON.parse(written);
  assert.equal(doc.version, 1);
  assert.equal(doc.terms.length, 3);
});

test('the `add` verb seeds from a phrase file and the built-in list stays the committed one', (t) => {
  const fx = scratch(t);
  const phrases = fx.phrasesFile('phrases.txt', ['zebracorp', 'zc mac']);
  const out = [];
  const err = [];
  const code = HT.main(['add', '--class', 'company', '--from-file', phrases, '--data-file', fx.dataFile],
    { write: (text) => out.push(text), error: (text) => err.push(text) });
  assert.equal(code, 0, err.join(''));
  assert.equal(`${out.join('')}${err.join('')}`.includes('zebracorp'), false, 'the verb prints counts only');
  assert.match(out.join(''), /added 3 digest/);
  assert.equal(fs.existsSync(HT.DATA_FILE), true, 'the committed list is still present');
});
