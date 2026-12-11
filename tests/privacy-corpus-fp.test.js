'use strict';

// The private-corpus fingerprint check, in-process. Unit tier — the tokeniser, the shingle
// fingerprint, the loader's fail-closed validation, the clustered finding rule and the scan's
// cost at size, all against a scratch config directory.
//
// EVERY value here is SYNTHETIC and built at run time: the module exists so that owner-authored
// text never reaches a repo, so this file must not spell any either. The corpus is a run of
// invented tokens, the key is derived from an invented seed, and the reference builder below
// reproduces the on-disk format the private builder writes without carrying any of its text.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const CF = require('../tools/privacy/corpus-fp');

const K = 8;
const W = 4;
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
const TOKEN_SPLIT_RE = /[^\p{L}\p{N}]+/u;
// A deterministic, synthetic key: derived at run time from a fixed invented seed, never a real
// secret. A fixed key keeps the winnowed set and therefore every assertion below deterministic.
const KEY_HEX = crypto.createHash('sha256').update('corpus-fp-test-key-seed').digest('hex');
const KEY = Buffer.from(KEY_HEX, 'hex');
const KEY_ID = crypto.createHash('sha256').update(KEY).digest('hex').slice(0, 8);

/** Synthetic tokens: an invented alphabet, disjoint from SIDEWORDS so a "no overlap" text is exact. */
const CORPUS_WORDS = Array.from({ length: 240 }, (_, index) => `corpustok${index}`);
const SIDE_WORDS = Array.from({ length: 240 }, (_, index) => `sidetok${index}`);

/** A scratch config home; removed after the test. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-fp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// --- reference builder (independent of tools/privacy/corpus-fp.js) -------------------------------
// It reproduces the private builder: the same tokeniser, an HMAC over every 8-token shingle, and a
// rightmost-min winnowing window of four, then the on-disk document.

function refTokenize(text) {
  const tokens = [];
  const lines = String(text).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const folded = lines[index].normalize('NFKC').replace(ZERO_WIDTH_RE, '').toLowerCase();
    for (const value of folded.split(TOKEN_SPLIT_RE)) if (value !== '') tokens.push({ value, line: index + 1 });
  }
  return tokens;
}

function refAllFingerprints(tokens) {
  const out = [];
  for (let start = 0; start + K <= tokens.length; start += 1) {
    const message = tokens.slice(start, start + K).map((token) => token.value).join(' ');
    out.push(crypto.createHmac('sha256', KEY).update(message).digest('hex').slice(0, 16));
  }
  return out;
}

/** Rightmost-min winnowing: the minimum (rightmost on a tie) of every window of W hashes. */
function refWinnow(hashes) {
  const kept = new Set();
  for (let start = 0; start + W <= hashes.length; start += 1) {
    let best = start;
    for (let index = start + 1; index < start + W; index += 1) if (hashes[index] <= hashes[best]) best = index;
    kept.add(hashes[best]);
  }
  return kept;
}

/** Write `.corpus-fp.json` and `.corpus-key` under `<configHome>/ctm-memda/privacy/`. */
function writeCorpus(configHome, { keyHex = KEY_HEX, keyId = KEY_ID, raw = null, skipKey = false } = {}) {
  const dir = path.join(configHome, 'ctm-memda', 'privacy');
  fs.rmSync(dir, { recursive: true, force: true }); // each case starts from an empty directory
  fs.mkdirSync(dir, { recursive: true });
  const fpFile = path.join(dir, '.corpus-fp.json');
  const keyFile = path.join(dir, '.corpus-key');
  if (!skipKey) fs.writeFileSync(keyFile, `${keyHex}\n`);
  fs.writeFileSync(fpFile, raw === null ? JSON.stringify(corpusDoc(keyId)) : raw);
  return { dir, fpFile, keyFile };
}

/** The fingerprint document the reference builder would write for the synthetic corpus. */
let cachedDoc = null;
function corpusDoc(keyId = KEY_ID) {
  if (cachedDoc === null) {
    const fps = [...new Set(refWinnow(refAllFingerprints(refTokenize(CORPUS_WORDS.join(' ')))))].sort();
    cachedDoc = { schema: 1, k: K, w: W, keyId, built_at: 'synthetic', sources: { synthetic: fps.length }, fps };
  }
  return { ...cachedDoc, keyId };
}

/** The winnowed fingerprint set of the synthetic corpus, as `load` would return it. */
function loadedCorpus() {
  return { ok: true, set: new Set(corpusDoc().fps), keyId: KEY_ID, key: KEY };
}

/**
 * Run starts whose shingle and the next one are both winnowed: two adjacent fingerprints, which is
 * the smallest run the check reports. Up to `count` of them, at least `gap` tokens apart.
 */
function adjacentKeptStarts(count, gap = 4) {
  const hashes = refAllFingerprints(refTokenize(CORPUS_WORDS.join(' ')));
  const kept = refWinnow(hashes);
  const starts = [];
  for (let start = 0; start + 1 < hashes.length; start += 1) {
    if (!kept.has(hashes[start]) || !kept.has(hashes[start + 1])) continue;
    if (starts.some((other) => Math.abs(other - start) < gap)) continue;
    starts.push(start);
    if (starts.length === count) break;
  }
  if (starts.length < count) throw new Error('the synthetic corpus has too few adjacent winnowed shingles');
  return starts;
}

/** A run start whose shingle and the next one are both winnowed: a two-shingle shared run. */
function adjacentKeptStart() {
  return adjacentKeptStarts(1)[0];
}

/** Tokens of `length`, starting at `start`, from the corpus run. */
function corpusRun(start, length) {
  return CORPUS_WORDS.slice(start, start + length);
}

/**
 * A deterministic 32-bit PRNG (mulberry32): a fixed seed makes every generated corpus, run and
 * context reproducible, so the property test below is exactly as deterministic as a fixed fixture.
 */
function prng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- tokeniser ----------------------------------------------------------------------------------

test('tokenize: NFKC, zero-width strip, lower-case, split on letters/numbers, line numbers kept', () => {
  const tokens = CF.tokenize('HÉLLO, World!\nFoo\u200BBar\tbaz-42');
  assert.deepEqual(tokens, [
    { value: 'héllo', line: 1 },
    { value: 'world', line: 1 },
    { value: 'foobar', line: 2 },
    { value: 'baz', line: 2 },
    { value: '42', line: 2 },
  ]);
  // A zero-width character spliced inside a word must not split it.
  assert.deepEqual(CF.tokenize('alpha\u200Bbeta').map((token) => token.value), ['alphabeta']);
  assert.deepEqual(CF.tokenize(''), []);
  assert.deepEqual(CF.tokenize(undefined), []);
});

test('tokenize: non-ASCII letters and digits are tokens, and full-width forms fold first', () => {
  // `[^\p{L}\p{N}]+` splits on everything that is neither a letter nor a number, whatever script.
  assert.deepEqual(CF.tokenize('naïve café 42').map((token) => token.value), ['naïve', 'café', '42']);
  // NFKC folds full-width ASCII to the ASCII tokens the builder seeded.
  assert.deepEqual(CF.tokenize('ＡＢＣ　１２３').map((token) => token.value), ['abc', '123']);
});

// --- fingerprint --------------------------------------------------------------------------------

test('fingerprints: one per 8-token shingle, the first 16 hex of the HMAC, with token spans', () => {
  const tokens = CF.tokenize(CORPUS_WORDS.slice(0, 20).join(' '));
  const fps = CF.fingerprints(CORPUS_WORDS.slice(0, 20).join(' '), KEY_HEX);
  assert.equal(fps.length, 20 - K + 1);
  const expected = crypto.createHmac('sha256', KEY)
    .update(CORPUS_WORDS.slice(0, K).join(' ')).digest('hex').slice(0, 16);
  assert.equal(fps[0].fp, expected);
  for (const [index, shingle] of fps.entries()) {
    assert.match(shingle.fp, /^[0-9a-f]{16}$/);
    assert.equal(shingle.tokenStart, index);
    assert.equal(shingle.tokenEnd, index + K - 1);
  }
  // A text shorter than one shingle has no fingerprint.
  assert.deepEqual(CF.fingerprints(tokens.slice(0, K - 1).map((token) => token.value).join(' '), KEY), []);
});

test('fingerprints: a Buffer key and its hex string are the same key', () => {
  const text = CORPUS_WORDS.slice(0, 12).join(' ');
  assert.deepEqual(CF.fingerprints(text, KEY_HEX), CF.fingerprints(text, KEY));
});

// --- defaultPath --------------------------------------------------------------------------------

test('defaultPath: XDG_CONFIG_HOME first, an empty one means unset, home fallback', () => {
  assert.equal(CF.defaultPath({ env: { XDG_CONFIG_HOME: '/tmp/xdg' }, homeDir: '/home/x' }),
    '/tmp/xdg/ctm-memda/privacy/.corpus-fp.json');
  assert.equal(CF.defaultPath({ env: { XDG_CONFIG_HOME: '   ' }, homeDir: '/home/x' }),
    '/home/x/.config/ctm-memda/privacy/.corpus-fp.json');
  assert.equal(CF.defaultPath({ env: {}, homeDir: '/home/x' }),
    '/home/x/.config/ctm-memda/privacy/.corpus-fp.json');
  assert.equal(CF.keyPath('/a/b/.corpus-fp.json'), '/a/b/.corpus-key');
});

// --- load + scan --------------------------------------------------------------------------------

test('load: reads the fingerprint file and the key beside it through the default path', (t) => {
  const home = scratch(t);
  writeCorpus(home);
  const env = { ...process.env, XDG_CONFIG_HOME: home };
  const loaded = CF.load(CF.defaultPath({ env, homeDir: home }));
  assert.equal(loaded.ok, true);
  assert.equal(loaded.keyId, KEY_ID);
  assert.deepEqual([...loaded.set].sort(), corpusDoc().fps);
});

test('load: the no-argument default path reads XDG_CONFIG_HOME from the environment', (t) => {
  const home = scratch(t);
  writeCorpus(home);
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  t.after(() => { if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved; });
  const loaded = CF.load(); // no argument: uses the real default-path resolution
  assert.equal(loaded.ok, true);
  assert.equal(loaded.keyId, KEY_ID);
});

test('scanText: a property test — every 11-token shared run in random context is found', (t) => {
  scratch(t);
  const rand = prng(0x5eed1234);
  // A synthetic corpus and its rightmost-min winnowing, both from the seeded PRNG. The run and the
  // surrounding context come from two disjoint alphabets, so context can never contribute a hit and
  // every finding has to come from the shared run itself.
  const CORPUS_VOCAB = Array.from({ length: 400 }, (_, index) => `propcorp${index}`);
  const CONTEXT_VOCAB = Array.from({ length: 400 }, (_, index) => `propctx${index}`);
  const corpusTokens = Array.from({ length: 6000 }, () => ({
    value: CORPUS_VOCAB[Math.floor(rand() * CORPUS_VOCAB.length)],
  }));
  const set = refWinnow(refAllFingerprints(corpusTokens));
  const loaded = { ok: true, set, keyId: KEY_ID, key: KEY };
  const contextRun = () => {
    const length = 10 + Math.floor(rand() * 20);
    return Array.from({ length }, () => CONTEXT_VOCAB[Math.floor(rand() * CONTEXT_VOCAB.length)]);
  };

  const TRIALS = 200;
  const lengths = [11, 16, 24];
  const found = new Map(lengths.map((length) => [length, 0]));
  const blocked = new Map(lengths.map((length) => [length, 0]));
  for (const length of lengths) {
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const start = Math.floor(rand() * (corpusTokens.length - length + 1));
      const run = corpusTokens.slice(start, start + length).map((token) => token.value);
      const text = [...contextRun(), ...run, ...contextRun()].join(' ');
      const findings = CF.scanText(text, loaded, KEY);
      if (findings.length >= 1) found.set(length, found.get(length) + 1);
      if (findings.some((finding) => finding.tier === 'block')) blocked.set(length, blocked.get(length) + 1);
    }
  }
  const share = (map, length) => `${((map.get(length) / TRIALS) * 100).toFixed(0)}%`;
  for (const length of lengths) {
    process.stdout.write(`[privacy-corpus-fp] shared run of ${length} tokens: found ${share(found, length)}, `
      + `block tier ${share(blocked, length)}\n`);
  }
  // A run of at least w+k-1 = 11 shared tokens always keeps one fingerprint, so every such run
  // must be found; longer runs are reported too but their tier mix is measured, not asserted.
  assert.equal(found.get(11), TRIALS, 'every 11-token shared run must be found');
});

test('scanText: a shared run that spans a newline is reported once, at its first token', (t) => {
  scratch(t);
  const loaded = loadedCorpus();
  const run = corpusRun(adjacentKeptStart(), 11);
  // The run is split across two lines: five tokens, then the rest. The first shingle still starts on
  // line 2, so the finding is reported there.
  const text = [
    SIDE_WORDS.slice(0, 12).join(' '),
    run.slice(0, 5).join(' '),
    run.slice(5).join(' '),
  ].join('\n');
  const findings = CF.scanText(text, loaded, KEY);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 2);
  assert.ok(findings[0].run >= 2);
});

test('scanText: two shared runs separated by unrelated tokens give two findings', (t) => {
  scratch(t);
  const loaded = loadedCorpus();
  const starts = adjacentKeptStarts(2, 30);
  const first = corpusRun(starts[0], 11);
  const second = corpusRun(starts[1], 11);
  // Both runs on one line, far apart, with disjoint side words between them.
  const text = `${first.join(' ')} ${SIDE_WORDS.slice(0, 40).join(' ')} ${second.join(' ')}`;
  const findings = CF.scanText(text, loaded, KEY);
  assert.equal(findings.length, 2, 'each separated run is its own finding');
  for (const finding of findings) {
    assert.equal(finding.line, 1);
    assert.ok(finding.run >= 2);
  }
});

test('scanText: a text with no overlap at all gives no findings', (t) => {
  scratch(t);
  const loaded = loadedCorpus();
  const text = [SIDE_WORDS.slice(0, 40).join(' '), SIDE_WORDS.slice(60, 120).join(' ')].join('\n');
  assert.deepEqual(CF.scanText(text, loaded, KEY), []);
});

test('scanText: a one-token edit inside a 30-token shared run is still found', (t) => {
  scratch(t);
  const loaded = loadedCorpus();
  const start = adjacentKeptStart();
  const run = corpusRun(start, 30);
  const edited = [...run];
  edited[20] = 'sidetokz'; // one token changed, 20 tokens into the run
  const text = `${SIDE_WORDS.slice(0, 10).join(' ')}\n${edited.join(' ')}`;
  const findings = CF.scanText(text, loaded, KEY);
  assert.ok(findings.length >= 1, 'the surviving first half of the run must be found');
  assert.equal(findings[0].line, 2);
  assert.ok(findings.some((finding) => finding.run >= 2));
});

test('scanText: a single isolated shared shingle is one rank finding', (t) => {
  scratch(t);
  const loaded = loadedCorpus();
  // One 8-token window that the builder kept, alone between disjoint side words: exactly one
  // shingle hits, which is a cluster of one and so a rank finding rather than a block.
  const hashes = refAllFingerprints(refTokenize(CORPUS_WORDS.join(' ')));
  const kept = refWinnow(hashes);
  const keptStart = hashes.findIndex((hash) => kept.has(hash));
  assert.ok(keptStart >= 0, 'the corpus must keep at least one shingle');
  const window = corpusRun(keptStart, K);
  const text = `${SIDE_WORDS.slice(0, 10).join(' ')} ${window.join(' ')} ${SIDE_WORDS.slice(10, 20).join(' ')}`;
  const findings = CF.scanText(text, loaded, KEY);
  assert.equal(findings.length, 1, 'one shingle alone is a finding');
  assert.equal(findings[0].line, 1);
  assert.equal(findings[0].run, 1);
  assert.equal(findings[0].tier, 'rank');
});

test('a finding carries only line, rule, run and tier — never any text', (t) => {
  const home = scratch(t);
  writeCorpus(home);
  const loaded = loadedCorpus();
  const run = corpusRun(adjacentKeptStart(), 12);
  const findings = CF.scanText(run.join(' '), loaded, KEY);
  assert.ok(findings.length >= 1);
  for (const finding of findings) {
    assert.deepEqual(Object.keys(finding).sort(), ['line', 'rule', 'run', 'tier']);
    assert.equal(finding.rule, 'corpus-fp');
    assert.equal(typeof finding.run, 'number');
    assert.ok(finding.tier === 'block' || finding.tier === 'rank');
    assert.ok(!JSON.stringify(finding).includes('corpustok'), 'no finding prints a token');
  }
});

// --- load fails closed --------------------------------------------------------------------------

test('load: an absent file, an absent key, corrupt JSON and a key mismatch each name a reason', (t) => {
  const home = scratch(t);

  // absent fingerprint file
  writeCorpus(home, { skipKey: false });
  fs.rmSync(path.join(home, 'ctm-memda', 'privacy', '.corpus-fp.json'));
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'absent' });

  // absent key file
  writeCorpus(home, { skipKey: true });
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'absent' });

  // corrupt JSON
  writeCorpus(home, { raw: 'not json at all' });
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'corrupt' });

  // wrong schema
  writeCorpus(home, { raw: JSON.stringify({ schema: 2, k: K, w: W, keyId: KEY_ID, fps: [] }) });
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'corrupt' });

  // a k/w the scanner does not implement
  writeCorpus(home, { raw: JSON.stringify({ schema: 1, k: 7, w: W, keyId: KEY_ID, fps: [] }) });
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'corrupt' });

  // a malformed fingerprint
  writeCorpus(home, { raw: JSON.stringify({ schema: 1, k: K, w: W, keyId: KEY_ID, fps: ['xyz'] }) });
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'corrupt' });

  // key id mismatch
  writeCorpus(home, { keyId: 'deadbeef' });
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'key-mismatch' });

  // a key file that is not 64 hex
  writeCorpus(home, { keyHex: 'nothex' });
  assert.deepEqual(CF.load(CF.defaultPath({ env: { XDG_CONFIG_HOME: home }, homeDir: home })),
    { ok: false, reason: 'corrupt' });
});

test('the written fingerprint file never carries corpus text', (t) => {
  const home = scratch(t);
  writeCorpus(home);
  const written = fs.readFileSync(path.join(home, 'ctm-memda', 'privacy', '.corpus-fp.json'), 'utf8');
  assert.equal(written.includes('corpustok'), false, 'no token is written in the clear');
  assert.equal(fs.readFileSync(path.join(home, 'ctm-memda', 'privacy', '.corpus-key'), 'utf8').includes('corpustok'), false);
});

// --- cost at size -------------------------------------------------------------------------------

test('scanText: a 2 MB text against a 200k-fingerprint set finishes well inside a generous bound', (t) => {
  scratch(t);
  const target = 2 * 1024 * 1024;
  const words = [];
  let size = 0;
  for (let index = 0; size < target; index += 1) {
    const word = `perftok${index}`;
    words.push(word);
    size += word.length + 1;
  }
  const text = words.join(' ');

  const set = new Set();
  for (let index = 0; index < 200_000; index += 1) set.add(crypto.randomBytes(8).toString('hex'));

  const started = process.hrtime.bigint();
  const findings = CF.scanText(text, { ok: true, set, keyId: KEY_ID, key: KEY }, KEY);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  assert.ok(Array.isArray(findings));
  assert.ok(elapsedMs < 3000, `scan took ${elapsedMs.toFixed(0)} ms, over the 3000 ms bound`);
  process.stdout.write(`[privacy-corpus-fp] 2 MB scan over a 200k set: ${elapsedMs.toFixed(0)} ms, ${text.length} bytes\n`);
});
