'use strict';

// One embedding-input function and one
// content hash for every producer.
//
// embeddingInput equals each producer's OLD expression over 1,000 generated rows per
//        type (empty, whitespace-only, exactly 512/513 chars, multi-byte around the cut,
//        emoji, combining characters). The old expressions are copied here VERBATIM as
//        reference functions, so this compares the new module against the shipped behaviour
//        rather than against itself. The knowledge-search site is the one intended difference and
//        is asserted explicitly below.
// textHash is sha256 of the NFC-normalized bytes: 32 bytes, 'é' == 'e' + U+0301.
// modelKeyFor({name,provider,dimensions,quantize}) is `provider/name@dims:dtype`.
// The source check is not vacuous — it flags the old expression on an in-test fixture.
// (run separately) the existing embeddings/backfill suites stay green.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  embeddingInput,
  textHash,
  modelKeyFor,
  MEMORY_INPUT_CHARS,
  KNOWLEDGE_INPUT_CHARS,
  DOCUMENT_INPUT_CHARS,
} = require('../embeddings/embedding-input');

// ---------------------------------------------------------------------------------------
// The OLD expressions, copied verbatim from the producer sites they replace. These are the
// contract: an input change that is not the documented knowledge-search alignment must show up as a
// failure here.
const oldMemoryText = (m) => (m.content || '').substring(0, 512);                             // loops/backfill.js:548
const oldThinkMemoryText = (m) => (m.content || '').substring(0, 512);                        // loops/think.js:319
const oldBackfillKnowledgeText = (k) => `${k.subject} ${k.predicate} ${k.object}`.substring(0, 512); // loops/backfill-knowledge.js:46
const oldKnowledgeSearchText = (k) => `${k.subject} ${k.predicate} ${k.object}`.trim();       // brain/knowledge-search.js:188,212 (uncut, trimmed)
const oldDocumentText = (text) => String(text || '').slice(0, 2000);                          // api-memda.js:1318

// ---------------------------------------------------------------------------------------
// Deterministic fixtures (seeded LCG — a failure must be reproducible, never a fresh corpus).

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// Fixed edge cases first (the ones a naive cut gets wrong), then seeded pseudo-random strings.
const EDGE_STRINGS = [
  '', ' ', '   \t\n  ', '\n', 'a', 'a b c',
  'x'.repeat(11), 'x'.repeat(511), 'x'.repeat(512), 'x'.repeat(513), 'x'.repeat(2000), 'x'.repeat(2001),
  'é'.repeat(600),                  // 2-byte char straddling the cut
  'é'.repeat(400),                 // combining characters (800 UTF-16 units, stays NFD)
  '\u{1F600}'.repeat(400),               // astral: 2 UTF-16 units each, the cut can split a pair
  '中'.repeat(700),
  ' '.repeat(600),                       // whitespace-only, longer than the cut
  'a'.repeat(255) + '\u{1F600}' + 'b'.repeat(300),
  '  leading and trailing  ',
];

function buildCorpus(n = 1000) {
  const rng = makeRng(0xC0FFEE);
  const pool = ['a', 'b', 'Z', ' ', '\n', '\t', 'é', 'é', '\u{1F600}', '中', '​', '.'];
  const out = EDGE_STRINGS.slice();
  while (out.length < n) {
    const len = Math.floor(rng() * 700);
    let s = '';
    for (let i = 0; i < len; i += 1) s += pool[Math.floor(rng() * pool.length)];
    out.push(s);
  }
  return out.slice(0, n);
}

const CORPUS = buildCorpus(1000);

// A row is "embeddable" for the reference expressions exactly when the built text is not
// blank — the sites that skip blanks do it with their own predicate, not by trimming here.
function expectInput(entityType, row, buildExpected) {
  const expected = buildExpected(row);
  const got = embeddingInput(entityType, row);
  if (expected.trim() === '') assert.equal(got, null, `blank ${entityType} row must answer null`);
  else assert.equal(got, expected, `${entityType} input must equal the old producer expression`);
  return got;
}

describe('embedding-input — producer expression parity', () => {
  it('exposes the frozen cut lengths the producers used', () => {
    assert.equal(MEMORY_INPUT_CHARS, 512);
    assert.equal(KNOWLEDGE_INPUT_CHARS, 512);
    assert.equal(DOCUMENT_INPUT_CHARS, 2000);
  });

  it('equals the old memory expression over 1,000 rows (backfill.js and think.js)', () => {
    assert.equal(CORPUS.length, 1000);
    for (const content of CORPUS) {
      const row = { content };
      const viaBackfill = expectInput('memory', row, oldMemoryText);
      const viaThink = expectInput('memory', row, oldThinkMemoryText); // same site expression, kept explicit
      assert.equal(viaThink, viaBackfill);
    }
  });

  it('equals the old backfill-knowledge expression over 1,000 rows', () => {
    const rng = makeRng(0xBEEF);
    for (const s of CORPUS) {
      const subject = s;
      const predicate = CORPUS[Math.floor(rng() * CORPUS.length)];
      const object = CORPUS[Math.floor(rng() * CORPUS.length)];
      expectInput('knowledge', { subject, predicate, object }, oldBackfillKnowledgeText);
    }
  });

  it('equals the old document expression over 1,000 rows (prompt and session_analysis)', () => {
    // api-memda.js passed the composed text itself (context-api.js builds `${title}\n${content}`),
    // so the reference takes the raw text and the row is the { text } wrapper the producer passes.
    for (const text of CORPUS) {
      const expected = oldDocumentText(text);
      const viaPrompt = embeddingInput('prompt', { text });
      const viaAnalysis = embeddingInput('session_analysis', { text });
      if (expected.trim() === '') assert.equal(viaPrompt, null, 'blank prompt input must answer null');
      else assert.equal(viaPrompt, expected, 'prompt input must equal the old producer expression');
      assert.equal(viaAnalysis, viaPrompt);
    }
  });

  it('answers null exactly when the built text is blank, never an empty string', () => {
    assert.equal(embeddingInput('memory', { content: '' }), null);
    assert.equal(embeddingInput('memory', { content: '   \n\t ' }), null);
    assert.equal(embeddingInput('memory', { content: null }), null);
    assert.equal(embeddingInput('memory', {}), null);
    assert.equal(embeddingInput('memory', { content: ' '.repeat(600) }), null);
    assert.equal(embeddingInput('knowledge', { subject: ' ', predicate: '', object: '' }), null);
    assert.equal(embeddingInput('knowledge', {}), 'undefined undefined undefined');
    assert.equal(embeddingInput('prompt', { text: '\n\n' }), null);
    assert.equal(embeddingInput('session_analysis', { text: 0 }), null);
    assert.equal(embeddingInput('prompt', { text: ' ok ' }), ' ok ');
  });

  it('cuts at exactly the old length, by UTF-16 unit, for every type', () => {
    const long = 'ab'.repeat(2000);
    assert.equal(embeddingInput('memory', { content: long }).length, 512);
    assert.equal(embeddingInput('knowledge', { subject: long, predicate: '', object: '' }).length, 512);
    assert.equal(embeddingInput('prompt', { text: long }).length, 2000);
    assert.equal(embeddingInput('session_analysis', { text: long }).length, 2000);
    // No normalization or whitespace folding happens here (the hash is of the bytes sent).
    assert.equal(embeddingInput('memory', { content: 'é' }), 'é');        // precomposed stays precomposed
    assert.equal(embeddingInput('memory', { content: 'é' }), 'é'); // decomposed stays decomposed
  });

  it('throws TypeError for an entity type no producer registered', () => {
    for (const bad of ['entity', 'session', 'MEMORY', '', undefined, null]) {
      assert.throws(() => embeddingInput(bad, { content: 'x' }), TypeError);
    }
  });

  it('knowledge-search is now cut at 512 and no longer trimmed (the one intended change)', () => {
    const row = { subject: `  ${'S'.repeat(600)}  `, predicate: 'is', object: 'a thing' };
    const asSentBefore = oldKnowledgeSearchText(row);
    const asSentNow = embeddingInput('knowledge', row);

    assert.ok(asSentBefore.length > 512, 'the old knowledge-search input was uncut');
    assert.equal(asSentBefore, asSentBefore.trim(), 'the old knowledge-search input was trimmed');
    assert.notEqual(asSentNow, asSentBefore);
    assert.equal(asSentNow.length, 512);
    assert.equal(asSentNow, `${row.subject} ${row.predicate} ${row.object}`.substring(0, 512));
    assert.ok(asSentNow.startsWith('  S'), 'leading whitespace is kept — no trim');
  });
});

describe('embedding-input — textHash and modelKeyFor', () => {
  it('textHash is sha256 over NFC bytes — 32 bytes, stable hex', () => {
    assert.equal(textHash('a').length, 32);
    assert.equal(textHash('a').toString('hex'), 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb');
    assert.ok(textHash('é').equals(textHash('é')), 'NFC-normalized forms must hash equal');
    assert.ok(textHash('😀').equals(textHash('😀')));
    assert.equal(textHash('é').toString('hex'), textHash('é'.normalize('NFC')).toString('hex'));
    // The hash is of the bytes the provider sees: no folding, no trimming.
    assert.ok(!textHash('a ').equals(textHash('a')));
    assert.equal(textHash(42).toString('hex'), textHash('42').toString('hex'));
  });

  it('modelKeyFor names provider, model, dimensions and dtype', () => {
    assert.equal(
      modelKeyFor({ name: 'nomic-embed-text', provider: 'ollama', dimensions: 768, quantize: 'int8' }),
      'ollama/nomic-embed-text@768:int8',
    );
    assert.equal(
      modelKeyFor({ name: 'text-embedding-3-small', provider: 'openai', dimensions: 1536 }),
      'openai/text-embedding-3-small@1536:float32',
    );
  });
});

// ---------------------------------------------------------------------------------------
// No producer builds an embed input inline. A new producer must be added to this list.
const PRODUCER_FILES = [
  'embeddings/backfill-embed-v2.js', // backfill, think and backfill-knowledge all resolve through it
  'brain/knowledge-search.js',   // knowledge search
  'api-memda.js',                // api surface
];

const INLINE_CUT = /\.(?:substring|slice|substr)\(\s*0\s*,\s*(?:512|2000)\s*\)/;
const MENTIONS_INPUT_ROW = /\b(?:content|subject|predicate|object|text)\b/;

/** Lines that cut a row's own text to the embed length instead of calling embeddingInput(). */
function findInlineInputViolations(source) {
  const violations = [];
  source.split('\n').forEach((line, index) => {
    if (MENTIONS_INPUT_ROW.test(line) && INLINE_CUT.test(line)) {
      violations.push({ line: index + 1, text: line.trim() });
    }
  });
  return violations;
}

describe('one-input source check', () => {
  for (const rel of PRODUCER_FILES) {
    it(`${rel} builds its embed input through embeddingInput()`, () => {
      const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.match(source, /embeddingInput\(/, `${rel} must call embeddingInput()`);
      assert.deepEqual(
        findInlineInputViolations(source),
        [],
        `${rel} still composes an embed input inline`,
      );
    });
  }

  it('the check flags the old expression (it is not vacuous)', () => {
    const oldMemory = "  const texts = batch.map(m => (m.content || '').substring(0, 512));";
    const oldDocument = "  const clippedText = String(text || '').slice(0, 2000);";
    assert.equal(findInlineInputViolations(oldMemory).length, 1);
    assert.equal(findInlineInputViolations(oldDocument).length, 1);
    assert.match(findInlineInputViolations(oldMemory)[0].text, /substring\(0, 512\)/);
    assert.equal(findInlineInputViolations(oldMemory)[0].line, 1);

    // A cut that is not on a row's own text (or is not the embed length) is not a violation.
    assert.deepEqual(findInlineInputViolations('  const id = String(entityId).slice(0, 64);'), []);
    assert.deepEqual(findInlineInputViolations('  const text = embeddingInput("memory", m);'), []);
  });
});
