'use strict';

// The owner-voice-pack-quality-and-pool-reads design.
// All text here is synthetic: placeholder words, example.com links and U0…-style ids.
// No real names, messages or ids ever appear in this file.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  cleanExemplarText,
  containsPii,
  familyTier,
  pairSurfaceOf,
  pairSurfaceOfFamily,
  pairSurfaceOfRow,
  piiKinds,
  registerOfPairSurface,
  rowFamily,
  surfaceFamily,
  exemplarQuality,
  isSensitiveTopic,
  jaccardOf,
  PAIR_SURFACES,
  MIN_PROSE_WORDS,
  MAX_URL_SHARE,
  NEAR_DUP_JACCARD,
  NEAR_DUP_SHINGLE,
  SLACK_APP_FOOTER_RE,
  MCP_SUFFIX_LINE_RE,
  SENSITIVE_TOPIC_RE,
} = require('../lib/exemplar-text');

const SOURCE_PATH = path.join(__dirname, '..', 'lib', 'exemplar-text.js');

const FOOTER_STAR = '\n\n*Sent using* <@U0ABC123|Claude>';
const FOOTER_UNDERSCORE = '\n_Sent using_ <@U0ABC123>';
const THREAD_LINE = '\nThread: 3 replies (latest: 2026-01-01 10:00:00 EDT)';
const THREAD_LINE_ONE = '\nThread: 1 reply (latest: 2026-01-02 09:00:00 EDT)';
const FILES_LINE = '\nFiles: a.pdf (ID: F1, application/pdf, 1 KB)';

const note = (n, prefix = 'word') => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');

describe('constants', () => {
  test('exports the frozen thresholds and the three regexes', () => {
    assert.equal(MIN_PROSE_WORDS, 20);
    assert.equal(MAX_URL_SHARE, 0.5);
    assert.equal(NEAR_DUP_JACCARD, 0.8);
    assert.equal(NEAR_DUP_SHINGLE, 4);
    assert.ok(SLACK_APP_FOOTER_RE instanceof RegExp);
    assert.ok(MCP_SUFFIX_LINE_RE instanceof RegExp);
    assert.ok(SENSITIVE_TOPIC_RE instanceof RegExp);
    // `/g` on either of these would make `.test()` stateful across calls.
    assert.equal(SLACK_APP_FOOTER_RE.global, false);
    assert.equal(MCP_SUFFIX_LINE_RE.global, false);
  });
});

describe('cleanExemplarText strips the Slack app footer', () => {
  test('both footer forms are stripped, with the text before them kept', () => {
    const body = 'Thanks for the quick turnaround on this one.';
    assert.equal(cleanExemplarText(body + FOOTER_STAR), body);
    assert.equal(cleanExemplarText(body + FOOTER_UNDERSCORE), body);
  });

  test('null and undefined clean to the empty string', () => {
    assert.equal(cleanExemplarText(null), '');
    assert.equal(cleanExemplarText(undefined), '');
  });

  test('a mid-text mention is left alone', () => {
    const text = 'Thanks <@U1|x> — I will pick this up after lunch.';
    assert.equal(cleanExemplarText(text), text);
  });

  test('the footer is stripped when a Files:/Thread: line precedes or follows it', () => {
    const body = 'Nice work shipping that, the rollout looked smooth.';
    assert.equal(cleanExemplarText(body + FOOTER_STAR + THREAD_LINE), body);
    assert.equal(cleanExemplarText(body + THREAD_LINE + FOOTER_STAR), body);
    assert.equal(cleanExemplarText(body + FILES_LINE + FOOTER_STAR), body);
    assert.equal(cleanExemplarText(body + FOOTER_STAR + FILES_LINE + THREAD_LINE), body);
  });
});

describe('cleanExemplarText strips trailing parser lines only', () => {
  test('any trailing mix of Thread:/Files: lines is removed from the end', () => {
    const body = 'The note above is the whole message.';
    assert.equal(cleanExemplarText(body + THREAD_LINE), body);
    assert.equal(cleanExemplarText(body + THREAD_LINE_ONE), body);
    assert.equal(cleanExemplarText(body + FILES_LINE), body);
    assert.equal(cleanExemplarText(body + THREAD_LINE + FILES_LINE), body);
    assert.equal(cleanExemplarText(body + FILES_LINE + THREAD_LINE + FILES_LINE), body);
  });

  test('a Files: line followed by more prose is kept', () => {
    const text = 'Draft below.\nFiles: a.pdf (ID: F1, application/pdf, 1 KB)\nLet me know what you think.';
    assert.equal(cleanExemplarText(text), text);
  });

  test('a Thread:/Files: line that is not at the end is kept', () => {
    const text = 'Thread: 3 replies (latest: 2026-01-01 10:00:00 EDT)\nThat was the thread summary.';
    assert.equal(cleanExemplarText(text), text);
  });
});

describe('exemplarQuality', () => {
  test('a 19-prose-word note is too_short, a 25-word note is ok', () => {
    const short = exemplarQuality(note(19));
    assert.deepEqual(short, { ok: false, prose_words: 19, url_share: 0, reason: 'too_short' });

    const ok = exemplarQuality(note(25));
    assert.equal(ok.prose_words, 25);
    assert.equal(ok.url_share, 0);
    assert.equal(ok.reason, null);
    assert.equal(ok.ok, true);
  });

  test('exactly MIN_PROSE_WORDS prose words passes the floor', () => {
    assert.equal(exemplarQuality(note(MIN_PROSE_WORDS)).ok, true);
    assert.equal(exemplarQuality(note(MIN_PROSE_WORDS - 1)).reason, 'too_short');
  });

  test('a link-dominated one-liner is mostly_links (checked before too_short)', () => {
    const q = exemplarQuality('<https://example.com/x|example.com/x> ok');
    assert.equal(q.reason, 'mostly_links');
    assert.equal(q.ok, false);
    assert.ok(q.url_share > MAX_URL_SHARE, `url_share=${q.url_share}`);
    assert.ok(q.prose_words < MIN_PROSE_WORDS, `prose_words=${q.prose_words}`);
  });

  test('links, mentions and emoji codes do not count as prose words', () => {
    const q = exemplarQuality(`Short update. <https://example.com/y|link> <@U2|Alex Example> :tada:`);
    assert.equal(q.prose_words, 2);
    assert.equal(q.reason, 'too_short');
  });

  test('empty text is too_short with url_share 0', () => {
    assert.deepEqual(exemplarQuality(''), { ok: false, prose_words: 0, url_share: 0, reason: 'too_short' });
  });

  test('each CJK ideograph run costs ceil(len / 2) words', () => {
    // 40 Han characters in one token -> 20 prose words, exactly at the floor.
    const han40 = '中'.repeat(40);
    const q = exemplarQuality(han40);
    assert.equal(q.prose_words, 20);
    assert.equal(q.ok, true);
    assert.equal(exemplarQuality('中'.repeat(38)).prose_words, 19);
  });

  test('a note at the prose floor with a short link still passes the URL ceiling', () => {
    const q = exemplarQuality(`${note(25)} <https://example.com/z|see here>`);
    assert.ok(q.url_share <= MAX_URL_SHARE, `url_share=${q.url_share}`);
    assert.equal(q.ok, true);
  });
});

describe('jaccardOf', () => {
  test('identical texts score 1, unrelated texts score below 0.2', () => {
    const a = note(40, 'alpha');
    assert.equal(jaccardOf(a, a), 1);

    const b = note(30, 'beta');
    const c = note(30, 'gamma');
    assert.ok(jaccardOf(b, c) < 0.2, `jaccard=${jaccardOf(b, c)}`);
  });

  test('a 3-word prefix added to a 40-word text stays above NEAR_DUP_JACCARD', () => {
    const base = note(40, 'token');
    const withPrefix = `pre one two ${base}`;
    const score = jaccardOf(base, withPrefix);
    assert.ok(score >= NEAR_DUP_JACCARD, `jaccard=${score}`);
    assert.ok(score < 1);
  });

  test('case is folded and whitespace runs collapse', () => {
    const plain = note(10, 'case');
    assert.equal(jaccardOf(plain, `  ${plain.toUpperCase()}  `), 1);
  });

  test('texts shorter than NEAR_DUP_SHINGLE words use the whole word list as one shingle', () => {
    assert.equal(jaccardOf('alpha beta', 'alpha beta'), 1);
    assert.equal(jaccardOf('alpha beta', 'alpha gamma'), 0);
    assert.equal(jaccardOf('alpha beta', 'alpha beta gamma delta epsilon'), 0);
  });

  test('two empty texts score 0 (not 1)', () => {
    assert.equal(jaccardOf('', ''), 0);
    assert.equal(jaccardOf('   ', ''), 0);
    assert.equal(jaccardOf(null, undefined), 0);
  });
});

describe('isSensitiveTopic', () => {
  test('promotion, calibration and rating-cycle talk is sensitive', () => {
    assert.equal(isSensitiveTopic('the promotion case is due'), true);
    assert.equal(isSensitiveTopic('calibration next week'), true);
    assert.equal(isSensitiveTopic('E6 promotion timing'), true);
    assert.equal(isSensitiveTopic('your rating cycle closes today'), true);
    assert.equal(isSensitiveTopic('please update the PIP doc'), true);
    assert.equal(isSensitiveTopic('the bonus numbers are final'), true);
    assert.equal(isSensitiveTopic('she is on sick leave this week'), true);
  });

  test('an ordinary congratulation is not sensitive', () => {
    assert.equal(isSensitiveTopic('congrats on your promotion!'), false);
    assert.equal(isSensitiveTopic('nice work on the launch, that was smooth'), false);
  });

  test('empty and non-string input is not sensitive', () => {
    assert.equal(isSensitiveTopic(''), false);
    assert.equal(isSensitiveTopic(null), false);
    assert.equal(isSensitiveTopic(undefined), false);
  });
});

describe('purity (module contract)', () => {
  const source = fs.readFileSync(SOURCE_PATH, 'utf8');

  test('the module requires nothing (no fs/net/child_process)', () => {
    assert.equal(/\brequire\s*\(/.test(source), false, 'exemplar-text.js must not require anything');
    assert.equal(/\bprocess\s*\./.test(source), false, 'exemplar-text.js must not touch process');
  });

  test('the module never reads process.env', () => {
    assert.equal(/process\.env/.test(source), false);
  });

  test('the module is CommonJS with use strict and the documented export surface', () => {
    assert.ok(source.startsWith("'use strict';"));
    assert.equal(typeof module.exports, 'object');
    assert.deepEqual(Object.keys(require('../lib/exemplar-text')).sort(), [
      'MAX_URL_SHARE',
      'MCP_SUFFIX_LINE_RE',
      'MIN_PROSE_WORDS',
      'NEAR_DUP_JACCARD',
      'NEAR_DUP_SHINGLE',
      'PAIR_SURFACES',
      'PII_PATTERNS',
      'SENSITIVE_TOPIC_RE',
      'SLACK_APP_FOOTER_RE',
      'cleanExemplarText',
      'containsPii',
      'exemplarQuality',
      'familyTier',
      'isSensitiveTopic',
      'jaccardOf',
      'pairSurfaceOf',
      'pairSurfaceOfFamily',
      'pairSurfaceOfRow',
      'piiKinds',
      'registerOfPairSurface',
      'rowFamily',
      'surfaceFamily',
    ]);
  });

  test('the module is deterministic across calls (no hidden state)', () => {
    const text = `settled.${FOOTER_STAR}${THREAD_LINE}`;
    assert.equal(cleanExemplarText(text), cleanExemplarText(text));
    assert.equal(exemplarQuality(note(30)).reason, exemplarQuality(note(30)).reason);
    assert.equal(jaccardOf(note(8, 'x'), note(8, 'x')), jaccardOf(note(8, 'x'), note(8, 'x')));
  });
});

describe('the ONE pair surface', () => {
  test('PAIR_SURFACES is the frozen four-surface vocabulary', () => {
    assert.deepEqual(PAIR_SURFACES, ['chat', 'email', 'text', 'document']);
    assert.ok(Object.isFrozen(PAIR_SURFACES));
  });

  test('one fixture row per pair surface maps to the same surface through the row resolver', () => {
    const fixtures = [
      ['chat', { source: 'slack', memory_type: 'message_sent' }],
      ['email', { source: 'email', memory_type: 'email_sent' }],
      ['text', { source: 'imessage', memory_type: 'message_sent' }],
      ['document', { source: 'drive', memory_type: 'drive_doc_chunk' }],
    ];
    for (const [surface, row] of fixtures) {
      assert.equal(pairSurfaceOfRow(row), surface);
    }
    // A row outside the vocabulary is not a pair surface.
    assert.equal(pairSurfaceOfRow({ source: 'other', memory_type: 'other' }), null);
    assert.equal(pairSurfaceOfRow(null), null);

    // A document chunk is NOT a channel family — serving reads `rowFamily`, so its own
    // vocabulary must not grow a `document` member.
    assert.equal(rowFamily({ source: 'drive', memory_type: 'drive_doc_chunk' }), null);
    assert.equal(pairSurfaceOfFamily('nope'), null);
  });

  test('the stored metadata wins over the source row, and the register is derived, not stored twice', () => {
    const slackRow = { source: 'slack', memory_type: 'message_sent' };
    assert.equal(pairSurfaceOf({ surface: 'email' }, slackRow), 'email', 'a recorded surface is the fact');
    assert.equal(pairSurfaceOf({ surface: 'nope' }, slackRow), 'chat', 'an unknown surface falls through to the row');
    assert.equal(pairSurfaceOf({ register: 'document' }, slackRow), 'document', 'a legacy document row has no source row family of its own');
    assert.equal(pairSurfaceOf({}, slackRow), 'chat');
    assert.equal(pairSurfaceOf({}, null), null);

    assert.equal(registerOfPairSurface('document'), 'document');
    for (const surface of ['chat', 'email', 'text']) assert.equal(registerOfPairSurface(surface), 'message');
    assert.equal(registerOfPairSurface('nope'), null);
  });
});

describe('quoted material is not the owner\'s words', () => {
  test('a forward banner cuts everything after it', () => {
    const text = 'FYI ---------- Forwarded message --------- From: A Person <a.person@example.com> Date: Thu, Jul 9';
    assert.equal(cleanExemplarText(text), 'FYI');
  });

  test('a reply header cuts the quoted thread; raw and escaped quote lines are dropped', () => {
    assert.equal(
      cleanExemplarText('Sounds good, ship it.\n\nOn Tue, May 5, 2026 at 4:00 PM Someone <x@example.com> wrote:\n> earlier text'),
      'Sounds good, ship it.',
    );
    assert.equal(cleanExemplarText('> their point\n&gt; more of it\nmy reply stands'), 'my reply stands');
  });

  test('unquoted text is unchanged', () => {
    const text = 'We decided to roll out on Monday. On second thought, Tuesday works better.';
    assert.equal(cleanExemplarText(text), text);
  });
});

describe('structured personal data', () => {
  test('email, phone, national id and street address are each detected', () => {
    assert.deepEqual(piiKinds('write to a.person@example.com'), ['email_address']);
    assert.deepEqual(piiKinds('call 555-010-0199 today'), ['phone_number']);
    assert.deepEqual(piiKinds('call (425) 555-0100 today'), ['phone_number']);
    assert.deepEqual(piiKinds('id 123-45-6789 on file'), ['national_id']);
    assert.deepEqual(piiKinds('the site is 1200 12th Ave NE, Springfield'), ['street_address']);
    assert.deepEqual(piiKinds('meet at 42 Elm Street'), ['street_address']);
  });

  test('dates, ids, counts and ordinary prose are not personal data', () => {
    for (const text of [
      'We shipped 2026-11-15 build 1794769633147 at 10:30',
      'PR #12345 reached 1000 users in 3 weeks',
      'The E6 review is due Friday',
      'Slack mention <@U0ABC123> and link <https://example.com/doc|doc>',
      '',
    ]) {
      assert.equal(containsPii(text), false, text);
    }
    assert.equal(containsPii(null), false);
  });
});

describe('channel families', () => {
  test('surfaces and stored rows map onto the same families', () => {
    assert.equal(surfaceFamily('slack_thread'), 'slack');
    assert.equal(surfaceFamily('email'), 'email');
    assert.equal(surfaceFamily('card_doc'), 'document');
    assert.equal(surfaceFamily('chat'), null);
    assert.equal(rowFamily({ source: 'slack', memory_type: 'message_sent' }), 'slack');
    assert.equal(rowFamily({ source: 'email', memory_type: 'email_sent' }), 'email');
    assert.equal(rowFamily({ source: 'imessage', memory_type: 'message_sent' }), 'text');
    assert.equal(rowFamily({ source: 'memda-writing', memory_type: 'writing_pair' }), null);
  });

  test('familyTier: own family, then unknown, then any other; no request family keeps order', () => {
    assert.deepEqual(['slack', null, 'email', 'text'].map((f) => familyTier('slack', f)), [0, 1, 2, 2]);
    assert.deepEqual(['email', 'slack', null, 'text'].map((f) => familyTier('document', f)), [0, 1, 2, 3]);
    assert.deepEqual(['slack', null, 'text'].map((f) => familyTier(null, f)), [0, 0, 0]);
  });
});
