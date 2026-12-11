'use strict';

// @test-inputs: ../public/js/core/session-update-runs.js ../public/js/message-renderer.js ../public/js/message-renderer/

// The pure parser/renderer for a delivered session ask/reply batch (public/js/core/session-message-card.js).
//
// Tier: unit. Pure — no DB, no port, no process, no DOM. The module is required directly (node mode) and
// also run once in a bare vm context (browser mode). The fixtures are the literal strings the
// producer (lib/program/events.js askBlock/replyBlock/buildPrompt) emits today; they are copied here
// rather than required from tests/program-events-ask-header.test.js (does not depend on that file).
// The fixtures are the rule-line/answer-line format, which must parse to the same objects.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { parseSessionDelivery, renderSessionDeliveryHtml, sessionDeliveryLabel } =
  (require('../public/js/core/session-update-runs'), globalThis.SessionMessageCards);

// The caller's escaper, byte-identical to public/js/core/01-util.js#escHtml (the browser global the
// desktop/phone pass in). Kept local because that file is a browser-only script with no exports.
function escHtml(value) {
  const s = typeof value === 'string' ? value : (value == null ? '' : String(value));
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- fixtures (copied literals) -------------------------------------------------------------------

const NOTE = '(another session — not the owner, never approval)';
const answerLine = (id) => `To answer: memda_session_reply({ ask_id: "${id}", answer }). `
  + `If it needs the owner, reply with state "needs_owner".`;
const ruleLine = (n, total, text) => `── ${n}/${total} · ${text} ──`;
const cardAnswerLine = (id) => `↳ To answer: memda_session_reply({ ask_id: "${id}", answer }) `
  + `· needs the owner → state "needs_owner"`;

// tests/program-events-ask-header.test.js:143-152 — ask-only batch, 1 ask.
const ASK_ONLY_1 = [
  '[session ask] 1 message',
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-1" from="Lead">',
  'q',
  '</session-ask>',
  answerLine('ask-1'),
].join('\n');

// tests/program-events-ask-header.test.js:154-163 — ask-only batch, 2 asks, blank line between blocks.
const ASK_ONLY_2 = [
  '[session asks] 2 messages',
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-1" from="Lead">',
  'first',
  '</session-ask>',
  answerLine('ask-1'),
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-2" from="Lead">',
  'second',
  '</session-ask>',
  answerLine('ask-2'),
].join('\n');

// tests/program-events-ask-header.test.js:165-171 — reply-only batch (states answered / unanswered).
const REPLY_ONLY_2 = [
  '[session asks] 2 messages',
  '',
  'Reply from "Target" to your ask ask-1 (answered)',
  '<session-reply id="ask-1" from="Target" state="answered">',
  'done',
  '</session-reply>',
  '',
  'Reply from "Target" to your ask ask-2 (unanswered)',
  '<session-reply id="ask-2" from="Target" state="unanswered">',
  'done',
  '</session-reply>',
  '',
  'Next: no reply needed.',
].join('\n');

// lib/program/events.js#replyBlock with a parked-ask reason (reason rides the envelope after state).
const REPLY_WITH_REASON = [
  '[session asks] 1 message',
  '',
  'Reply from "Target" to your ask ask-9 (parked)',
  '<session-reply id="ask-9" from="Target" state="parked" reason="target_gone">',
  'the target session is gone',
  '</session-reply>',
].join('\n');

// tests/program-events-ask-header.test.js:173-185 — mixed batch: program lines first, real program header.
const MIXED = [
  '[program Example Program] 2 updates (1 session ask)',
  '- message: run the gate',
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-1" from="Lead">',
  'is the gate green?',
  '</session-ask>',
  answerLine('ask-1'),
  '',
  'Next: open program_board for detail, then act on the lane(s) above.',
].join('\n');

// tests/program-events-ask-header.test.js:109-124 — a 3,900-char question and a multi-line question.
const LONG_QUESTION = `q${'x'.repeat(3898)}z`;
const LONG_ASK = [
  '[session ask] 1 message',
  '',
  `Ask from "interruption" ${NOTE}`,
  '<session-ask id="ask-1" from="interruption">',
  LONG_QUESTION,
  '</session-ask>',
  answerLine('ask-1'),
].join('\n');

const MULTILINE_ASK = [
  '[session ask] 1 message',
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-1" from="Lead">',
  'one',
  'two',
  '',
  'four',
  '</session-ask>',
  answerLine('ask-1'),
].join('\n');

// The example's delivered text (numbered rule lines, arrow answer line). The ids, session
// labels and bodies are SYNTHETIC placeholders of the same shape; the originals were plainly real
// sessions and are not reproduced here.
const CARD_EXAMPLE = [
  '[session asks] 2 messages',
  '',
  ruleLine(1, 2, `ask from "session-a" ${NOTE}`),
  '<session-ask id="ask_0000000000000001" from="session-a">',
  'From session 00000001 …',
  '</session-ask>',
  cardAnswerLine('ask_0000000000000001'),
  '',
  ruleLine(2, 2, 'reply from "00000002" to your ask ask_0000000000000002 (answered)'),
  '<session-reply id="ask_0000000000000002" from="00000002" state="answered">',
  'Acknowledged. …',
  '</session-reply>',
].join('\n');

// Spelling of ASK_ONLY_2: same objects as the original input.
const CARD_ASK_ONLY_2 = [
  '[session asks] 2 messages',
  '',
  ruleLine(1, 2, `ask from "Lead" ${NOTE}`),
  '<session-ask id="ask-1" from="Lead">',
  'first',
  '</session-ask>',
  cardAnswerLine('ask-1'),
  '',
  ruleLine(2, 2, `ask from "Lead" ${NOTE}`),
  '<session-ask id="ask-2" from="Lead">',
  'second',
  '</session-ask>',
  cardAnswerLine('ask-2'),
].join('\n');

// The producer's NEW spelling: the same ask, whose question cites a ruling the owner withdrew, with
// CTM's checked footnote between the closing tag and the answer line. Copied literal-for-literal from
// lib/program/events-render.js#askBlock — the footnote lines carry the two-character indent the
// renderer prints, and they land in `notes`, never in the message body.
const ASK_WITH_NOTES_QUESTION = 'is rul_fedcba9876543210 still in force?';
const ASK_WITH_NOTES = [
  '[session ask] 1 message',
  '',
  ruleLine(1, 1, `ask from "Lead" ${NOTE}`),
  '<session-ask id="ask-1" from="Lead">',
  ASK_WITH_NOTES_QUESTION,
  '</session-ask>',
  '↳ CTM: rul_fedcba9876543210 is WITHDRAWN (by "example-program" (EM of program "example-program"), 09:41Z); scope program "Example Program".',
  cardAnswerLine('ask-1'),
].join('\n');

// The SAME ask with no citation at all: its parsed message must be the message above, byte for byte.
const ASK_WITHOUT_NOTES = [
  '[session ask] 1 message',
  '',
  ruleLine(1, 1, `ask from "Lead" ${NOTE}`),
  '<session-ask id="ask-1" from="Lead">',
  ASK_WITH_NOTES_QUESTION,
  '</session-ask>',
  cardAnswerLine('ask-1'),
].join('\n');

// The NEW producer spelling, copied literal-for-literal from what lib/program/events-render.js emits —
// the rule line carries the sender's WHOLE identity (the payload's `from_line`), the
// program header ends with the reader's own seat, and a payload whose `from_title` was a raw UUID
// reads `session <id8>`. These must parse to exactly the objects the older spellings do.
const LEAD_IDENTITY = '"Lead" (TL of program "Example Program")';

// tests/program-events-ask-header.test.js — the same 2-ask batch, in the same spelling.
const LEAD_ASK_ONLY_2 = [
  '[session asks] 2 messages',
  '',
  ruleLine(1, 2, `ask from ${LEAD_IDENTITY} ${NOTE}`),
  '<session-ask id="ask-1" from="Lead">',
  'first',
  '</session-ask>',
  cardAnswerLine('ask-1'),
  '',
  ruleLine(2, 2, `ask from ${LEAD_IDENTITY} ${NOTE}`),
  '<session-ask id="ask-2" from="Lead">',
  'second',
  '</session-ask>',
  cardAnswerLine('ask-2'),
].join('\n');

// The same reply batch, in the same spelling.
const LEAD_REPLY_ONLY_2 = [
  '[session asks] 2 messages',
  '',
  ruleLine(1, 2, `reply from "Target" (TL of program "Example Program") to your ask ask-1 (answered)`),
  '<session-reply id="ask-1" from="Target" state="answered">',
  'done',
  '</session-reply>',
  '',
  ruleLine(2, 2, `reply from "Target" (TL of program "Example Program") to your ask ask-2 (unanswered)`),
  '<session-reply id="ask-2" from="Target" state="unanswered">',
  'done',
  '</session-reply>',
  '',
  'Next: no reply needed.',
].join('\n');

// A payload whose sender had no title but a UUID (the 88% case still in flight).
const UUID_ASK = [
  '[session ask] 1 message',
  '',
  ruleLine(1, 1, `ask from "session abcdef01" ${NOTE}`),
  '<session-ask id="ask-1" from="session abcdef01">',
  'q',
  '</session-ask>',
  cardAnswerLine('ask-1'),
].join('\n');

// A mixed batch in the spelling: the reader's seat in the header, the sender line on the program
// row, the identity in the ask's rule line.
const LEAD_MIXED = [
  '[program Example Program] 2 updates (1 session ask) · you are its TL',
  '- message from "example-program" (EM of program "example-program"): run the gate',
  '',
  ruleLine(1, 1, `ask from ${LEAD_IDENTITY} ${NOTE}`),
  '<session-ask id="ask-1" from="Lead">',
  'is the gate green?',
  '</session-ask>',
  cardAnswerLine('ask-1'),
  '',
  'Next: open program_board for detail, then act on the lane(s) above.',
].join('\n');

// The format before the batch header existed: the text opens with the envelope tag itself.
const BARE_LEGACY = [
  '<session-ask id="ask-1" from="Lead">',
  'q',
  '</session-ask>',
  answerLine('ask-1'),
].join('\n');

// tests/program-events-ask-header.test.js:195-207 — program-only batch: no block, so null.
const PROGRAM_ONLY = [
  '[program Example Program] 2 updates',
  '- lane lane-one: person',
  '- lane lane-one: person',
  'Next: open program_board for detail, then act on the lane(s) above.',
].join('\n');

const ask = (id, from, body, extra = {}) => ({ type: 'ask', id, from, state: '', reason: '', body, ...extra });
const reply = (id, from, state, body, reason = '') => ({ type: 'reply', id, from, state, reason, body });

// The fixtures ------------------------------------------------------------------

test('an asks-only 1-message delivery parses to header, one ask and no notes', () => {
  assert.deepEqual(parseSessionDelivery(ASK_ONLY_1), {
    header: '[session ask] 1 message',
    programLines: [],
    messages: [ask('ask-1', 'Lead', 'q')],
    notes: [],
  });
});

test('an asks-only 2-message delivery keeps both asks and both bodies', () => {
  assert.deepEqual(parseSessionDelivery(ASK_ONLY_2), {
    header: '[session asks] 2 messages',
    programLines: [],
    messages: [ask('ask-1', 'Lead', 'first'), ask('ask-2', 'Lead', 'second')],
    notes: [],
  });
});

test('a reply-only delivery carries state per message; the footer lands in notes', () => {
  assert.deepEqual(parseSessionDelivery(REPLY_ONLY_2), {
    header: '[session asks] 2 messages',
    programLines: [],
    messages: [reply('ask-1', 'Target', 'answered', 'done'), reply('ask-2', 'Target', 'unanswered', 'done')],
    notes: ['Next: no reply needed.'],
  });
});

test('a reply with a reason keeps the reason and the state', () => {
  assert.deepEqual(parseSessionDelivery(REPLY_WITH_REASON), {
    header: '[session asks] 1 message',
    programLines: [],
    messages: [reply('ask-9', 'Target', 'parked', 'the target session is gone', 'target_gone')],
    notes: [],
  });
});

test('a mixed batch keeps its program lines, its ask and its footer note', () => {
  assert.deepEqual(parseSessionDelivery(MIXED), {
    header: '[program Example Program] 2 updates (1 session ask)',
    programLines: ['message: run the gate'],
    messages: [ask('ask-1', 'Lead', 'is the gate green?')],
    notes: ['Next: open program_board for detail, then act on the lane(s) above.'],
  });
});

test('a 3,900-char question is delivered whole, and a multi-line body keeps its line breaks', () => {
  assert.equal(parseSessionDelivery(LONG_ASK).messages[0].body, LONG_QUESTION);
  assert.equal(parseSessionDelivery(LONG_ASK).messages[0].body.length, 3900);
  assert.equal(parseSessionDelivery(MULTILINE_ASK).messages[0].body, 'one\ntwo\n\nfour');
});

test('the example parses (ask then reply, rule lines and arrow answer line consumed)', () => {
  assert.deepEqual(parseSessionDelivery(CARD_EXAMPLE), {
    header: '[session asks] 2 messages',
    programLines: [],
    messages: [
      ask('ask_0000000000000001', 'session-a', 'From session 00000001 …'),
      reply('ask_0000000000000002', '00000002', 'answered', 'Acknowledged. …'),
    ],
    notes: [],
  });
});

test('CTM\'s checked-reference footnote is a note, so the parsed message body is unchanged', () => {
  const withNotes = parseSessionDelivery(ASK_WITH_NOTES);
  const without = parseSessionDelivery(ASK_WITHOUT_NOTES);
  assert.deepEqual(withNotes.messages, without.messages, 'the envelope and its body are untouched by the footnote');
  assert.equal(withNotes.header, without.header);
  assert.deepEqual(withNotes.programLines, without.programLines);
  assert.deepEqual(withNotes.notes, [
    '↳ CTM: rul_fedcba9876543210 is WITHDRAWN (by "example-program" (EM of program "example-program"), 09:41Z); scope program "Example Program".',
  ]);
  assert.deepEqual(without.notes, []);
  assert.equal(withNotes.messages[0].body, ASK_WITH_NOTES_QUESTION);
});

test('a bare legacy block (text opens with the envelope tag) has an empty header', () => {
  assert.deepEqual(parseSessionDelivery(BARE_LEGACY), {
    header: '',
    programLines: [],
    messages: [ask('ask-1', 'Lead', 'q')],
    notes: [],
  });
});

test('the "+N more waiting" line is a note, like the footer', () => {
  const text = [
    '[session asks] 1 message',
    '',
    'Reply from "Target" to your ask ask-1 (answered)',
    '<session-reply id="ask-1" from="Target" state="answered">',
    'done',
    '</session-reply>',
    '',
    '+2 more waiting; they arrive with your next report or when you are idle.',
    '',
    'Next: no reply needed.',
  ].join('\n');
  assert.deepEqual(parseSessionDelivery(text).notes, [
    '+2 more waiting; they arrive with your next report or when you are idle.',
    'Next: no reply needed.',
  ]);
});

test('\\r\\n line endings parse identically to \\n', () => {
  assert.deepEqual(parseSessionDelivery(ASK_ONLY_1.replace(/\n/g, '\r\n')), parseSessionDelivery(ASK_ONLY_1));
  assert.deepEqual(parseSessionDelivery(CARD_EXAMPLE.replace(/\n/g, '\r\n')), parseSessionDelivery(CARD_EXAMPLE));
});

// --- The rule-line format ---------------------------------------------------------------

test('the rule-line spelling parses to the same objects as the original one', () => {
  assert.deepEqual(parseSessionDelivery(CARD_ASK_ONLY_2), parseSessionDelivery(ASK_ONLY_2));
});


test('the spelling parses to the SAME objects as the older ones it replaces', () => {
  // The rule line gained the sender's identity and the header gained the reader's seat; the parsed
  // objects the cards are built from are byte-identical.
  assert.deepEqual(parseSessionDelivery(LEAD_ASK_ONLY_2), parseSessionDelivery(CARD_ASK_ONLY_2));
  assert.deepEqual(parseSessionDelivery(LEAD_ASK_ONLY_2), parseSessionDelivery(ASK_ONLY_2));
  assert.deepEqual(parseSessionDelivery(LEAD_REPLY_ONLY_2), parseSessionDelivery(REPLY_ONLY_2));
});

test('a UUID-shaped from_title reads `session <id8>` in the tag, and the batch still parses', () => {
  assert.deepEqual(parseSessionDelivery(UUID_ASK), {
    header: '[session ask] 1 message',
    programLines: [],
    messages: [ask('ask-1', 'session abcdef01', 'q')],
    notes: [],
  });
  assert.equal(UUID_ASK.includes('abcdef01-2910'), false, 'no raw UUID reaches the delivered text');
});

test('the mixed batch parses its program line, its ask and its footer, and labels the program', () => {
  const parsed = parseSessionDelivery(LEAD_MIXED);
  assert.deepEqual(parsed, {
    header: '[program Example Program] 2 updates (1 session ask) · you are its TL',
    programLines: ['message from "example-program" (EM of program "example-program"): run the gate'],
    messages: [ask('ask-1', 'Lead', 'is the gate green?')],
    notes: ['Next: open program_board for detail, then act on the lane(s) above.'],
  });
  // The label regexes still read the header prefix, seat and all (session-update-runs.js:521, :602).
  assert.equal(sessionDeliveryLabel(parsed), 'Program Example Program · 2 updates');
});

// --- Fallback (null) -------------------------------------------------------------------------

test('a program-only batch, an <agent-message>, a <cross-session-message> and an unclosed block all return null', () => {
  assert.equal(parseSessionDelivery(PROGRAM_ONLY), null, 'program-only batch: no block');
  assert.equal(parseSessionDelivery('<agent-message from="x">\nhello\n</agent-message>'), null);
  assert.equal(parseSessionDelivery('<cross-session-message from="x">\nhello\n</cross-session-message>'), null);
  assert.equal(parseSessionDelivery([
    '[session ask] 1 message',
    '',
    `Ask from "Lead" ${NOTE}`,
    '<session-ask id="ask-1" from="Lead">',
    'q',
  ].join('\n')), null, 'an unclosed block is never a half card');
  assert.equal(parseSessionDelivery(''), null);
  assert.equal(parseSessionDelivery(null), null);
  assert.equal(parseSessionDelivery('just prose, no envelope'), null);
});

test('an envelope tag with an unknown attribute order returns null for the whole text', () => {
  const text = [
    '<session-ask from="Lead" id="ask-1">',
    'q',
    '</session-ask>',
    answerLine('ask-1'),
  ].join('\n');
  assert.equal(parseSessionDelivery(text), null);
});

test('a close tag mid-line does not close a block — only a whole-line close tag counts', () => {
  const text = [
    '[session ask] 1 message',
    '',
    `Ask from "Lead" ${NOTE}`,
    '<session-ask id="ask-1" from="Lead">',
    'see </session-ask> here, mid-line',
    '</session-ask>',
    answerLine('ask-1'),
  ].join('\n');
  assert.equal(parseSessionDelivery(text).messages[0].body, 'see </session-ask> here, mid-line');
});

// --- Escaping and the single body path -------------------------------------------------------

test('hostile attributes are escaped, and the body takes ONLY deps.formatMsgText', () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const text = [
    '[session ask] 1 message',
    '',
    `Ask from "${hostile}" ${NOTE}`,
    `<session-ask id="${hostile}" from="${hostile}">`,
    '<script>alert(1)</script>',
    '</session-ask>',
    cardAnswerLine(hostile),
  ].join('\n');
  const parsed = parseSessionDelivery(text);
  assert.equal(parsed.messages[0].from, hostile, 'the parser hands the raw value to the renderer');

  const seen = [];
  const html = renderSessionDeliveryHtml(parsed, {
    escHtml,
    formatMsgText: (body) => { seen.push(body); return 'BODY_MARKER'; },
  });

  assert.deepEqual(seen, ['<script>alert(1)</script>'], 'the body is passed only through deps.formatMsgText');
  assert.ok(html.includes('BODY_MARKER'), 'the body is the formatMsgText output');
  assert.equal(html.includes('<script>'), false, 'no raw body markup reaches the HTML');
  assert.equal(html.includes('<img'), false, 'no raw attribute markup reaches the HTML');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the hostile from/id is escaped');
  assert.ok(html.includes(`data-ask-id="&lt;img src=x onerror=alert(1)&gt;"`));
});

test('quotes in a parsed attribute value are escaped (a hostile state cannot break out)', () => {
  const parsed = {
    header: '[session asks] 1 message',
    programLines: ['a " line'],
    messages: [{
      type: 'reply',
      id: 'ask-"1"',
      from: 'say "hi"',
      state: 'needs"owner',
      reason: 'because "reason"',
      body: 'b',
    }],
    notes: ['a "note"'],
  };
  const html = renderSessionDeliveryHtml(parsed, { escHtml, formatMsgText: (body) => `<p>${escHtml(body)}</p>` });
  assert.ok(html.includes('&quot;'), 'quotes are escaped');
  assert.equal(html.includes('say "hi"'), false);
  assert.equal(html.includes('needs"owner'), false);
  assert.equal(html.includes('state-needsowner"'), true, 'the state class keeps only [A-Za-z0-9_-]');
  assert.ok(html.includes('<li>a &quot; line</li>'));
  assert.ok(html.includes('<div class="session-msgs-note">a &quot;note&quot;</div>'));
});

test('the card shell matches (ask carries the foot, reply carries state, ids ride data-ask-id)', () => {
  const askHtml = renderSessionDeliveryHtml(parseSessionDelivery(ASK_ONLY_1), { escHtml, formatMsgText: (b) => b });
  assert.ok(askHtml.startsWith('<div class="session-msgs">'));
  assert.ok(askHtml.includes('<div class="session-msg session-msg-ask" data-ask-id="ask-1">'));
  assert.ok(askHtml.includes('<span class="session-msg-kind">Ask</span>'));
  assert.ok(askHtml.includes('<span class="session-msg-from">Lead</span>'));
  assert.ok(askHtml.includes('<code class="session-msg-id">ask-1</code>'));
  assert.ok(askHtml.includes('class="session-msg-foot"'));
  assert.equal(askHtml.includes('session-msg-state'), false, 'an ask carries no state chip');

  const replyHtml = renderSessionDeliveryHtml(parseSessionDelivery(REPLY_WITH_REASON), { escHtml, formatMsgText: (b) => b });
  assert.ok(replyHtml.includes('<div class="session-msg session-msg-reply" data-ask-id="ask-9">'));
  assert.ok(replyHtml.includes('<span class="session-msg-state state-parked">parked</span>'));
  assert.ok(replyHtml.includes('<div class="session-msg-reason">target_gone</div>'));
  assert.equal(replyHtml.includes('session-msg-foot'), false, 'a reply carries no ask foot');

  const mixedHtml = renderSessionDeliveryHtml(parseSessionDelivery(MIXED), { escHtml, formatMsgText: (b) => b });
  assert.ok(mixedHtml.includes('<ul class="session-msgs-program"><li>message: run the gate</li></ul>'));
  assert.ok(mixedHtml.includes('<div class="session-msgs-note">Next: open program_board for detail, then act on the lane(s) above.</div>'));
});

// --- Labels ----------------------------------------------------------------------------------

test('sessionDeliveryLabel names the sender for one message, counts for several, and the program for a mixed batch', () => {
  assert.equal(sessionDeliveryLabel(parseSessionDelivery(ASK_ONLY_1)), 'Session ask from Lead');
  assert.equal(sessionDeliveryLabel(parseSessionDelivery(REPLY_WITH_REASON)), 'Reply from Target (parked)');
  assert.equal(sessionDeliveryLabel(parseSessionDelivery(ASK_ONLY_2)), '2 session messages · Lead');
  assert.equal(sessionDeliveryLabel(parseSessionDelivery(REPLY_ONLY_2)), '2 session messages · Target');
  assert.equal(sessionDeliveryLabel(parseSessionDelivery(MIXED)), 'Program Example Program · 2 updates');

  const threeSenders = {
    header: '[session asks] 3 messages',
    programLines: [],
    messages: [ask('a', 'Alpha', 'x'), ask('b', 'Beta', 'x'), ask('c', 'Gamma', 'x')],
    notes: [],
  };
  assert.equal(sessionDeliveryLabel(threeSenders), '3 session messages · Alpha, Beta, Gamma');

  const fourSenders = {
    header: '[session asks] 4 messages',
    programLines: [],
    messages: [ask('a', 'Alpha', 'x'), ask('b', 'Beta', 'x'), ask('c', 'Gamma', 'x'), ask('d', 'Delta', 'x')],
    notes: [],
  };
  assert.equal(sessionDeliveryLabel(fourSenders), '4 session messages · Alpha, Beta, Gamma…');
});

// --- Dual mode -------------------------------------------------------------------------------

test('requiring the module in node reads no DOM and starts no timers; in a script scope its functions are globals', () => {
  assert.equal(typeof document, 'undefined', 'the node test env has no DOM');

  let timers = 0;
  const realSetInterval = globalThis.setInterval;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setInterval = (...args) => { timers += 1; return realSetInterval(...args); };
  globalThis.setTimeout = (...args) => { timers += 1; return realSetTimeout(...args); };
  try {
    delete require.cache[require.resolve('../public/js/core/session-update-runs')];
    const fresh = (require('../public/js/core/session-update-runs'), globalThis.SessionMessageCards);
    assert.equal(timers, 0, 'the require starts no timers');
    assert.deepEqual(Object.keys(fresh).sort(), ['CTM_DELIVERY_HEADER_PATTERNS', 'installSessionMessageCards', 'parseSessionDelivery', 'renderSessionDeliveryHtml', 'sessionDeliveryLabel', 'sessionDeliveryPromptLabel', 'sessionPeerBodyHtml', 'sessionPeerKind']);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.setTimeout = realSetTimeout;
  }

  // Browser mode: run the source as a classic script in a bare context. A module-scope DOM read throws,
  // and the card section's public names land on window as globals.
  const source = fs.readFileSync(path.join(__dirname, '../public/js/core/session-update-runs.js'), 'utf8');
  let domTouched = 0;
  const sandbox = {
    setInterval: () => { timers += 1; return 0; },
    setTimeout: () => { timers += 1; return 0; },
  };
  sandbox.window = sandbox;
  // An MR is present (the desktop order), so neither section of the file needs a DOMContentLoaded hook.
  sandbox.MR = {};
  sandbox.document = new Proxy({}, {
    get() { domTouched += 1; throw new Error('DOM access at module scope'); },
  });
  vm.createContext(sandbox);
  vm.runInContext(`${source}\n;globalThis.__cards = { parseSessionDelivery, renderSessionDeliveryHtml, sessionDeliveryLabel, sessionPeerKind, sessionPeerBodyHtml };`, sandbox);
  assert.equal(domTouched, 0, 'the module never touches the DOM');
  for (const name of ['parseSessionDelivery', 'renderSessionDeliveryHtml', 'sessionDeliveryLabel', 'sessionPeerKind', 'sessionPeerBodyHtml']) {
    assert.equal(typeof sandbox.__cards[name], 'function');
    assert.equal(typeof sandbox[name], 'function', `${name} is a global in a script scope`);
  }
});

// --- Abuse case ---------------------------------------------------------------------------------

test('abuse: six asks in one ~12,000-char delivery — blank lines, a fenced block, a mid-line close tag and ── all recovered exactly', () => {
  const bodies = [];
  const blocks = [];
  for (let i = 1; i <= 6; i += 1) {
    const body = [
      `message ${i} line one`,
      '',
      '```js',
      'const x = 1;   // a fenced code block, with a blank line above it',
      '```',
      '',
      'a mid-line literal </session-reply> must never close this block',
      `rule characters: ── ${i}/6 · not a rule line ──`,
      '- not a program line',
      `padding ${'y'.repeat(1500)}`,
    ].join('\n');
    bodies.push(body);
    blocks.push([
      ruleLine(i, 6, `ask from "peer-${i}" ${NOTE}`),
      `<session-ask id="ask-${i}" from="peer-${i}">`,
      body,
      '</session-ask>',
      cardAnswerLine(`ask-${i}`),
    ].join('\n'));
  }
  const text = ['[session asks] 6 messages', '', blocks.join('\n\n')].join('\n');
  assert.ok(text.length > 11000 && text.length < 13000, `the delivery is ~12,000 chars (was ${text.length})`);

  const parsed = parseSessionDelivery(text);
  assert.equal(parsed.header, '[session asks] 6 messages');
  assert.deepEqual(parsed.programLines, []);
  assert.deepEqual(parsed.notes, []);
  assert.deepEqual(parsed.messages, bodies.map((body, index) => ask(`ask-${index + 1}`, `peer-${index + 1}`, body)));
  assert.equal(parsed.messages.length, 6);
  assert.ok(parsed.messages[0].body.includes('```js'));
  assert.ok(parsed.messages[0].body.includes('\n\n'), 'blank lines inside a body are kept');
  assert.ok(parsed.messages[0].body.includes('</session-reply>'));
  assert.ok(parsed.messages[0].body.includes('──'));
});

// Phone live terminal: the delivery headers the module recognises are the ingest classifier's
// own patterns, source for source — so the live-terminal label and the stored row's provenance agree.
test('CTM_DELIVERY_HEADER_PATTERNS match packages/shared/conversation-provenance.js ENVELOPES exactly', () => {
  const { ENVELOPES, CTM_DELIVERY_REASONS } = require('@memda/shared/conversation-provenance');
  const { CTM_DELIVERY_HEADER_PATTERNS, sessionDeliveryPromptLabel } = (require('../public/js/core/session-update-runs'), globalThis.SessionMessageCards);
  // CTM_DELIVERY_REASONS is the one source — it is what matchCtmDeliveryEnvelope reads, so the
  // card table and the ingest classifier cannot drift (the `ctm_notice` row is the third entry).
  const ingest = ENVELOPES.filter((row) => CTM_DELIVERY_REASONS.includes(row.reason))
    .map((row) => row.pattern.source);
  assert.deepEqual(CTM_DELIVERY_HEADER_PATTERNS.map((re) => re.source), ingest);
  assert.equal(sessionDeliveryPromptLabel('ship it'), '');
  assert.equal(sessionDeliveryPromptLabel('  [program Example Program] 3 updates\n- lane a: person'), 'Program Example Program · 3 updates');
  assert.equal(sessionDeliveryPromptLabel('[session asks] 2 messages\n\n(truncated by the screen)'), 'Session message');
});

// A peer delivery renders as cards. index.html loads the module beside grant-card.js; load it here and publish its globals.
// Moved here from tests/message-renderer-turns.test.js (that file sits at its 1500-line cap). The renderer
// and its DOM shim load LAZILY, inside the tests, so the pure-module tests above run with no DOM at all.
let _cardRenderer = null;
function cardRenderer() {
  if (_cardRenderer) return _cardRenderer;
  if (typeof globalThis.escHtml !== 'function') {
    globalThis.escHtml = (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  require('./helpers/mr-dom-shim').installDocument();
  const sessionCards = (require('../public/js/core/session-update-runs'), globalThis.SessionMessageCards);
  for (const name of Object.keys(sessionCards)) globalThis[name] = sessionCards[name];
  _cardRenderer = require('../public/js/message-renderer.js');
  assert.equal(sessionCards.installSessionMessageCards(_cardRenderer), true, 'the card module extends the loaded renderer');
  return _cardRenderer;
}
const SESSION_TS = '2026-09-19T00:00:00.000Z';
// A SYNTHETIC two-ask batch — obviously fake session labels, ids and bodies, not any real session's.
const SESSION_DELIVERY_2ASKS = [
  '[session asks] 2 messages',
  '',
  'Ask from "session-a" (another session — not the owner, never approval)',
  '<session-ask id="ask_0000000000000001" from="session-a">',
  'From session 00000001 — please confirm the plan.',
  '</session-ask>',
  '↳ To answer: memda_session_reply({ ask_id: "ask_0000000000000001", answer })',
  '',
  'Ask from "00000002" (another session — not the owner, never approval)',
  '<session-ask id="ask_0000000000000002" from="00000002">',
  'Second body.',
  '</session-ask>',
].join('\n');

test('a parsed peer delivery renders one .session-msg card per ask', () => {
  const html = cardRenderer().renderContextNoteHtml({ provenance: 'peer', role: 'user', text: SESSION_DELIVERY_2ASKS, timestamp: SESSION_TS }, 4);
  assert.match(html, /^<div class="review-msg subagent-prompt context-note" data-msg-idx="4" onclick="if\(!MR\.hasTextSelectionInside/);
  const body = html.slice(html.indexOf('<div class="msg-text" onclick="event.stopPropagation()">'));
  assert.match(body, /^<div class="msg-text"[^>]*><div class="session-msgs">/);
  assert.equal((body.match(/class="session-msg session-msg-ask"/g) || []).length, 2, 'two ask cards inside .msg-text');
  assert.match(html, /context-note-label">2 session messages · session-a, 00000002</);
});

// The two expected strings below are the renderer's own output (captured before the edit), with the
// peer `expanded` class removed — only the msg-time slot is filled by its own expression.
test('an unparsed peer note and a non-peer note render byte-identically', () => {
  assert.equal(
    cardRenderer().renderContextNoteHtml({ provenance: 'peer', role: 'user', text: 'report body', timestamp: SESSION_TS }, 3),
    `<div class="review-msg subagent-prompt context-note" data-msg-idx="3" onclick="if(!MR.hasTextSelectionInside||!MR.hasTextSelectionInside(this)){this.classList.toggle('expanded')}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.classList.toggle('expanded')}" role="button" tabindex="0"><div class="msg-header"><span class="msg-role"><span class="thought-chevron">▶</span><span class="context-note-label">Message from another session</span></span><span class="msg-time">${new Date(SESSION_TS).toLocaleString()}</span></div><div class="msg-text" onclick="event.stopPropagation()"><p>report body</p></div></div>`,
  );
  assert.equal(
    cardRenderer().renderContextNoteHtml({ kind: 'context_note', provenance: 'skill_load', role: 'user', text: 'Base directory for this skill: my-skill/SKILL.md', timestamp: SESSION_TS }, 3),
    `<div class="review-msg subagent-prompt context-note" data-msg-idx="3" onclick="if(!MR.hasTextSelectionInside||!MR.hasTextSelectionInside(this)){this.classList.toggle('expanded')}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.classList.toggle('expanded')}" role="button" tabindex="0"><div class="msg-header"><span class="msg-role"><span class="thought-chevron">▶</span><span class="context-note-label">Skill loaded: my-skill</span></span><span class="msg-time">${new Date(SESSION_TS).toLocaleString()}</span></div><div class="msg-text" onclick="event.stopPropagation()"><p>Base directory for this skill: my-skill/SKILL.md</p></div></div>`,
  );
});
