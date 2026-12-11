'use strict';
// @test-inputs: ../lib/source-corpus/text.js ../lib/source-corpus/extract.js ../lib/jsonl-conversation-parser.js

// Unit tier: the pure text layer
// (lib/source-corpus/text.js) and the block extractor (lib/source-corpus/extract.js), including the
// Parity oracle against the existing parser's own output on small inline samples. No port, no
// database, no filesystem, no require('../db').

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  SHINGLE_N, PASSAGE_CHARS, PASSAGE_HARD_MAX, DEFAULT_BUDGET_CHARS,
  stripGutter, tokens, terms, quantities, quantityForms, fnv1a32, shingleHashes, passagesOf, sentencesOf,
} = require('../lib/source-corpus/text');
const { extractBlocks } = require('../lib/source-corpus/extract');
const { _parseJsonlIntoMessages } = require('../lib/jsonl-conversation-parser');
const ownerSinks = require('@memda/shared/owner-sinks');

test('text: stripGutter removes the line-number gutter from every line', () => {
  assert.equal(stripGutter('  12→alpha\n  34\tbeta\nplain'), 'alpha\nbeta\nplain');
  assert.equal(stripGutter('7→x'), 'x');
  assert.equal(stripGutter('no gutter here'), 'no gutter here');
});

test('text: tokens lower-case, join thousands separators, keep decimals', () => {
  assert.deepEqual(tokens('Total 1,234 items'), ['total', '1234', 'items']);
  assert.deepEqual(tokens('pi is 3.14'), ['pi', 'is', '3.14']);
  assert.deepEqual(tokens('Café Ünïcode'), ['café', 'ünïcode']);
});

test('text: terms keep >=3 chars (or 2 leading digits) and cut long non-numeric tokens to 6', () => {
  assert.deepEqual(terms('ab abc abcdefg 12 1'), ['abc', 'abcdef', '12']);
  assert.deepEqual(terms('abcdefghijk'), ['abcdef']);
  assert.deepEqual(terms('42 7'), ['42']);
});

test('text: quantities keep 2+ digit numbers, drop separators, ignore trailing percent, de-duplicate', () => {
  // `1,234` carries two value readings — the grouped integer AND the decimal `1.234` — so
  // the de-duplicated list holds both. Pins the readings themselves.
  assert.deepEqual(quantities('1,234 apples, 7 pears, 58%, and 1,234 again'), ['1234', '1.234', '58']);
  assert.deepEqual(quantities('nothing numeric here'), []);
});

test('text: shingleHashes hashes every 5-token window', () => {
  assert.equal(shingleHashes('alpha beta gamma delta').length, 0); // 4 tokens < SHINGLE_N
  assert.equal(shingleHashes('alpha beta gamma delta epsilon').length, 1);
  assert.equal(shingleHashes('alpha beta gamma delta epsilon zeta').length, 2);
  assert.equal(SHINGLE_N, 5);
});

test('text: passages accumulate lines to the target and pre-split a very long line', () => {
  const lines = Array.from({ length: 5 }, (_, i) => `line ${i} `.padEnd(400, 'x')).join('\n');
  const passages = passagesOf(lines);
  assert.ok(passages.length >= 2, 'multiple lines past the target close a passage');
  for (const p of passages) assert.ok(p.length <= PASSAGE_HARD_MAX, `passage ${p.length} <= ${PASSAGE_HARD_MAX}`);

  const long = 'y'.repeat(50000);
  const split = passagesOf(long);
  assert.ok(split.length > 1, 'a 50,000-char line is split');
  for (const p of split) assert.ok(p.length <= PASSAGE_HARD_MAX);
  assert.ok(split[0].length <= PASSAGE_CHARS + 1);
});

test('text: sentencesOf splits on sentence end (and CJK) or newline, keeps > 20 chars', () => {
  const s = sentencesOf('This first sentence is certainly long enough. Short. 这是一个足够长的中文句子用来验证分句切分是否正确。\nAnother line that is long enough too.');
  assert.equal(s.length, 3);
  assert.ok(s.includes('This first sentence is certainly long enough.'));
  assert.ok(s.includes('这是一个足够长的中文句子用来验证分句切分是否正确。'));
  assert.ok(!s.includes('Short.'));
});

test('extract: Claude assistant text and tool_use, and user tool_result', () => {
  const assistant = {
    type: 'assistant',
    timestamp: '2026-11-17T10:00:00.000Z',
    message: { role: 'assistant', content: [
      { type: 'text', text: 'Reading the packet.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/tmp/packet.md', offset: 3 } },
    ] },
  };
  const blocks = extractBlocks(assistant, 'claude');
  assert.deepEqual(blocks[0], { kind: 'model_text', text: 'Reading the packet.', at: '2026-11-17T10:00:00.000Z' });
  assert.equal(blocks[1].kind, 'tool_call');
  assert.equal(blocks[1].callId, 'toolu_1');
  assert.equal(blocks[1].name, 'Read');
  assert.ok(blocks[1].inputText.includes('/tmp/packet.md'));

  const user = {
    type: 'user',
    timestamp: '2026-11-17T10:00:01.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'The packet states a count.' }] },
  };
  assert.deepEqual(extractBlocks(user, 'claude'), [
    { kind: 'tool_result', callId: 'toolu_1', text: 'The packet states a count.', at: '2026-11-17T10:00:01.000Z' },
  ]);
});

test('extract: Codex assistant message, function_call and function_call_output', () => {
  const assistant = {
    type: 'response_item',
    timestamp: '2026-11-17T10:00:00.000Z',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looking now.' }] },
  };
  assert.deepEqual(extractBlocks(assistant, 'codex'), [{ kind: 'model_text', text: 'Looking now.', at: '2026-11-17T10:00:00.000Z' }]);

  const call = { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"command":["cat","packet.md"]}' } };
  const callBlocks = extractBlocks(call, 'codex');
  assert.equal(callBlocks[0].kind, 'tool_call');
  assert.equal(callBlocks[0].callId, 'call_1');
  assert.ok(callBlocks[0].inputText.includes('packet.md'));

  const output = { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: 'The packet states a count.' } };
  assert.deepEqual(extractBlocks(output, 'codex'), [{ kind: 'tool_result', callId: 'call_1', text: 'The packet states a count.', at: '' }]);
});

// On the parser's own Claude and Codex samples, the (callId, result text) set from extractBlocks
// equals the tool_result rows _parseJsonlIntoMessages produces.
function parserToolResults(content) {
  const messages = [];
  _parseJsonlIntoMessages(content, messages);
  return messages
    .filter((m) => m && m.metadata && m.metadata.kind === 'tool_result')
    .map((m) => ({ callId: m.metadata.callId, text: String(m.text || '').replace(/^\[Tool result[^\]]*\]\n?/, '') }));
}

function ourToolResults(lines, provider) {
  const messages = [];
  for (const line of lines) {
    const entry = JSON.parse(line);
    for (const block of extractBlocks(entry, provider)) {
      if (block.kind === 'tool_result') messages.push({ callId: block.callId, text: block.text });
    }
  }
  return messages;
}

test('parity: extractBlocks tool_result rows equal the parser rows (Claude)', () => {
  const lines = [
    JSON.stringify({ type: 'assistant', timestamp: '2026-11-17T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: '/tmp/a' } }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-11-17T10:00:01.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'alpha row holds the count' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-11-17T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: 'true' } }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-11-17T10:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'beta row holds another count' }] } }),
  ];
  assert.deepEqual(ourToolResults(lines, 'claude'), parserToolResults(lines.join('\n')));
});

test('parity: extractBlocks tool_result rows equal the parser rows (Codex)', () => {
  const lines = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1', originator: 'codex-tui', cwd: '/tmp' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-17T10:00:00.000Z', payload: { type: 'function_call', name: 'shell', call_id: 'call_a', arguments: '{"command":["cat","a"]}' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-17T10:00:01.000Z', payload: { type: 'function_call_output', call_id: 'call_a', output: 'alpha row holds the count' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-17T10:00:02.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-17T10:00:03.000Z', payload: { type: 'function_call_output', call_id: 'call_b', output: 'beta row holds another count' } }),
  ];
  assert.deepEqual(ourToolResults(lines, 'codex'), parserToolResults(lines.join('\n')));
});

test('constants: values and DEFAULT_BUDGET_CHARS', () => {
  assert.equal(DEFAULT_BUDGET_CHARS, 60000);
  assert.equal(PASSAGE_CHARS, 900);
  assert.equal(PASSAGE_HARD_MAX, 1440);
});

// ------------------------------------------------------------------------------------------------
// language-neutral text handling. Invented sentences only (repo fixture rule); no real
// names, no per-language branch anywhere in the implementation (it keys on Unicode script properties).
// ------------------------------------------------------------------------------------------------

/** A token two code points long — the unit an undelimited script is cut into. */
function isBigram(token) {
  return Array.from(token).length === 2;
}

test('tokens/terms: Chinese, Japanese (kana + kanji + Latin) and Thai clauses become bigrams', () => {
  // Chinese: one clause, no spaces. Every token is an overlapping bigram of the clause.
  const chinese = '市场报告已经完成，库存数字每天更新一次。';
  assert.deepEqual(tokens(chinese), [
    '市场', '场报', '报告', '告已', '已经', '经完', '完成',
    '库存', '存数', '数字', '字每', '每天', '天更', '更新', '新一', '一次',
  ]);
  assert.deepEqual(terms(chinese), tokens(chinese));
  assert.ok(tokens(chinese).every(isBigram), 'every Chinese token is a bigram');

  // Japanese mixes kana, kanji and Latin in one line; the Latin word and the number stay whole.
  const japanese = 'レポートを作成し、Python 3.14 を使用しました';
  const jaTokens = tokens(japanese);
  assert.deepEqual(jaTokens, [
    'レポ', 'ー', 'トを', 'を作', '作成', '成し',
    'python', '3.14',
    'を使', '使用', '用し', 'しま', 'まし', 'した',
  ]);
  assert.ok(jaTokens.includes('python'), 'the Latin word is one whole token');
  assert.ok(jaTokens.includes('3.14'), 'the number (with its decimal) is one whole token');
  assert.ok(jaTokens.every((token) => !(/[a-z]/.test(token) && /[^\x00-\x7F]/.test(token))),
    'no token glues a Latin word to a kana or kanji neighbour');
  assert.ok(terms(japanese).includes('python'));

  // Thai: no spaces at all, so the whole clause is one run of bigrams. The marks (U+0E47, U+0E49) are
  // inside the run now, so each of them is part of a bigram rather than breaking the word.
  const thai = 'รายงานตลาดเสร็จแล้ว';
  assert.deepEqual(tokens(thai), [
    'รา', 'าย', 'ยง', 'งา', 'าน', 'นต', 'ตล', 'ลา', 'าด', 'ดเ',
    'เส', 'สร', 'ร็', '็จ', 'จแ', 'แล', 'ล้', '้ว',
  ]);
  assert.deepEqual(terms(thai), tokens(thai), 'a Thai bigram is a term, never cut to a fragment');

  // Latin words and ASCII numbers inside a Chinese clause stay whole tokens.
  assert.deepEqual(tokens('市场报告2026已经完成'), ['市场', '场报', '报告', '2026', '已经', '经完', '完成']);
});

test('sentencesOf: Chinese, Hindi and English drafts split into their sentences', () => {
  // Three Chinese sentences with no spaces between them: the sentence terminator alone has to split.
  assert.deepEqual(sentencesOf('市场报告已经完成。库存数字每天更新一次。负责人在周二复核了全部记录。'), [
    '市场报告已经完成。',
    '库存数字每天更新一次。',
    '负责人在周二复核了全部记录。',
  ]);

  // Hindi ends its sentences with U+0964 DEVANAGARI DANDA, which the old `.!?。！？` list did not know.
  // Ordinary prose, vowel signs and all: `\p{M}` is part of the run class now, so each word is one
  // token and reaches the two-term floor (before every marked word was shredded by its marks).
  assert.deepEqual(sentencesOf('कमला ने वार्षिक समीक्षा की। टीम ने सभी रिकॉर्ड जाँचे। रिपोर्ट कल तैयार होगी।'), [
    'कमला ने वार्षिक समीक्षा की।',
    'टीम ने सभी रिकॉर्ड जाँचे।',
    'रिपोर्ट कल तैयार होगी।',
  ]);

  // English: the literal output of the implementation this change replaced (>20 chars, `.!?` + space).
  assert.deepEqual(
    sentencesOf('This first sentence is certainly long enough. Short. Another line that is long enough too.'),
    ['This first sentence is certainly long enough.', 'Another line that is long enough too.'],
  );
});

test('quantities: grouped, decimal, spaced and non-Latin digits all read the same number', () => {
  const intersects = (a, b) => quantities(a).some((form) => quantities(b).includes(form));

  assert.ok(intersects('1.234', '1234'), 'the grouped reading of 1.234 is 1234');
  assert.deepEqual(quantityForms('1.234'), [['1234', '1.234']]);
  assert.ok(intersects('1\u00A0234', '1234'), 'a U+00A0 group separator joins the number');
  assert.ok(intersects('1\u202F234', '1234'), 'so does U+202F');
  assert.ok(intersects('1\u2009234', '1234'), 'and U+2009');
  assert.ok(intersects('12,34,567', '1234567'), 'the Indian 2,2,…,3 grouping is one number');

  // Non-Latin decimal digits map to their ASCII value (UAX #44: Nd blocks are ten contiguous points).
  assert.deepEqual(quantities('١٢٣٤٥'), ['12345'], 'Arabic-Indic digits');
  assert.deepEqual(quantities('१२३४५'), ['12345'], 'Devanagari digits');

  // A decimal point is not a thousands separator: 3.5 must never become 35. It is also not nothing —
  // it is the decimal 3.5 (before the fraction was thrown away and this returned []).
  assert.equal(quantities('3.5').includes('35'), false);
  assert.deepEqual(quantities('3.5'), ['3.5']);
  assert.deepEqual(quantities('35'), ['35']);
});

test('regression: on English text the new rules equal the previous implementations exactly', () => {
  // Inline copies of the four implementations this change replaced. Kept here (not in lib/) so the
  // snapshot is a literal of the old behaviour, not a description of it.
  const OLD_TOKEN_RE = /[\p{L}\p{N}]+(?:\.\d+)?/gu;
  const OLD_THOUSANDS_RE = /(\d),(\d{3})/g;
  const oldTokens = (text) => String(text == null ? '' : text).toLowerCase().replace(OLD_THOUSANDS_RE, '$1$2').match(OLD_TOKEN_RE) || [];
  const oldTerms = (text) => {
    const out = [];
    for (const token of oldTokens(text)) {
      if (!(token.length >= 3 || /^\d{2}/.test(token))) continue;
      out.push(/^\d/.test(token) || token.length <= 6 ? token : token.slice(0, 6));
    }
    return out;
  };
  const oldQuantities = (text) => {
    const cleaned = String(text == null ? '' : text).replace(OLD_THOUSANDS_RE, '$1$2');
    const out = [];
    const seen = new Set();
    for (const match of cleaned.matchAll(/\d+/g)) {
      if (match[0].length < 2 || seen.has(match[0])) continue;
      seen.add(match[0]);
      out.push(match[0]);
    }
    return out;
  };
  const oldShingleHashes = (text) => {
    const toks = oldTokens(stripGutter(text));
    const out = [];
    for (let i = 0; i + SHINGLE_N <= toks.length; i += 1) out.push(fnv1a32(toks.slice(i, i + SHINGLE_N).join(' ')));
    return out;
  };

  const WORDS = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet'.split(' ');
  const TOTAL = 200;
  const lines = [];
  for (let i = 0; i < TOTAL; i += 1) {
    const words = [];
    for (let j = 0; j < 12; j += 1) words.push(WORDS[(i * 7 + j * 3) % WORDS.length]);
    // Plain integer runs only. Anything with a separator between digit groups is outside the
    // byte-identical guarantee narrows to "NFC text with no combining mark and no decimal number":
    // a `,`-grouped literal now also carries its decimal reading (`1,100` -> {"1100","1.1"}), which
    // Pins explicitly. An automatic token like `12.50` is the same story.
    words.push(String(1000 + ((i * 13) % 9000)));
    lines.push(words.join(' '));
  }
  assert.equal(lines.length, TOTAL);
  const fixture = lines.join('\n');

  for (const line of lines) {
    assert.deepEqual(tokens(line), oldTokens(line), `tokens: ${line}`);
    assert.deepEqual(terms(line), oldTerms(line), `terms: ${line}`);
    assert.deepEqual(quantities(line), oldQuantities(line), `quantities: ${line}`);
  }
  assert.deepEqual(tokens(fixture), oldTokens(fixture));
  assert.deepEqual(terms(fixture), oldTerms(fixture));
  assert.deepEqual(quantities(fixture), oldQuantities(fixture));
  assert.deepEqual(shingleHashes(fixture), oldShingleHashes(fixture), 'shingleHashes is unchanged');
  assert.deepEqual(shingleHashes(lines[7]), oldShingleHashes(lines[7]));
});

// ------------------------------------------------------------------------------------------------
// A combining mark belongs to the character it follows.
// ------------------------------------------------------------------------------------------------

test('Arabic words with and without their short-vowel marks are one term each', () => {
  // Invented phrases only. Marks (َ ِ ْ) are combining characters: before each one ended the run,
  // so every word was cut into fragments and `terms()` returned almost nothing.
  const BARE = 'كتب درس علم';
  const MARKED = 'كَتَبَ دَرَسَ عِلْمَ';
  assert.deepEqual(terms(BARE), ['كتب', 'درس', 'علم']);
  assert.deepEqual(terms(MARKED), ['كَتَبَ', 'دَرَسَ', 'عِلْمَ'],
    'each marked word is exactly one term, not cut at its marks');
  assert.equal(terms(MARKED).length, 3);
  assert.equal(ownerSinks.wordCount(MARKED), 3, 'wordCount equals the number of space-separated words');
  assert.equal(ownerSinks.wordCount(BARE), 3);
  assert.equal(ownerSinks.tokenize(MARKED).length, 3, 'the gate tokenizer sees three words too');
});
