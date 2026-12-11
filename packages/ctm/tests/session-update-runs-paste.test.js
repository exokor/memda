'use strict';

// sessionDeliveryPromptLabel is the phone's live-terminal rule for "this prompt row was typed by CTM,
// not by the owner" (public/m/app.js:9356 keeps "You" when it returns ''). Claude Code wraps a
// multi-line PTY write, so the label must read the row's SOLE paste body. Ids/texts are invented.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const cards = (require('../public/js/core/session-update-runs.js'), globalThis.SessionMessageCards);
const { sessionDeliveryPromptLabel, CTM_DELIVERY_HEADER_PATTERNS } = cards;

/** `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n` — Claude Code's wrapper. */
const wrapped = (body) => `\n\n<pasted_content id="0b1c">\n${body}\n</pasted_content id="0b1c">\n`;

const PROGRAM = '[program merge] 3 updates\n- lane a: person\n- lane b: green\n- lane c: queued';
const ASK = '[session asks] 2 messages\n\n── 1/2 · ask from "abcdef01" ──\n'
  + '<session-ask id="ask-1" from="abcdef01" state="open">\nis the gate green?\n</session-ask>';

test('the wrapped label is identical to the label on the body', () => {
  for (const body of [PROGRAM, ASK, '[session asks] 1 message', '[program queue] 1 update - x']) {
    assert.equal(
      sessionDeliveryPromptLabel(wrapped(body)),
      sessionDeliveryPromptLabel(body),
      body.slice(0, 40),
    );
  }
  assert.equal(sessionDeliveryPromptLabel(wrapped(PROGRAM)), 'Program merge · 3 updates');
  assert.equal(sessionDeliveryPromptLabel(wrapped('[session asks] 2 messages\n\n(truncated by the screen)')), 'Session message');
});

test('only a SOLE block is unwrapped; the owner and everything else keep ""', () => {
  for (const text of [
    wrapped('fix the bug'),
    'hi ' + wrapped(PROGRAM),
    wrapped(PROGRAM) + '\nthanks',
    wrapped(PROGRAM) + '\n\n' + wrapped(PROGRAM),
    'ship it',
    '',
  ]) {
    assert.equal(sessionDeliveryPromptLabel(text), '', JSON.stringify(text.slice(0, 40)));
  }
  // The unwrapped text keeps today's answers (the rule is anchored, mid-text mentions stay the owner's).
  assert.equal(sessionDeliveryPromptLabel('please read [program merge] 1 update then fix'), '');
  assert.equal(sessionDeliveryPromptLabel('  [program Merge] 3 updates\n- lane a: person'), 'Program Merge · 3 updates');
});

test('the wrapped row still parses through the card, not just the header test', () => {
  assert.equal(sessionDeliveryPromptLabel(wrapped(ASK)), sessionDeliveryPromptLabel(ASK));
  assert.notEqual(sessionDeliveryPromptLabel(wrapped(ASK)), 'Session message', 'the ask/reply card label wins');
});

test('a shell without the paste recogniser labels the raw text — never a throw', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/core/session-update-runs.js'), 'utf8');
  const sandbox = {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  assert.equal(typeof sandbox.SessionMessageCards.sessionDeliveryPromptLabel, 'function');
  assert.equal(sandbox.SessionMessageCards.sessionDeliveryPromptLabel(wrapped(PROGRAM)), '', 'no sole body → the wrapped text does not match');
  assert.equal(sandbox.SessionMessageCards.sessionDeliveryPromptLabel(PROGRAM), 'Program merge · 3 updates');
});

test('CTM_DELIVERY_HEADER_PATTERNS still match the ingest rows source for source', () => {
  const { ENVELOPES, CTM_DELIVERY_REASONS } = require('@memda/shared/conversation-provenance');
  const ingest = ENVELOPES
    .filter((row) => CTM_DELIVERY_REASONS.includes(row.reason))
    .map((row) => row.pattern.source);
  assert.deepEqual(CTM_DELIVERY_HEADER_PATTERNS.map((re) => re.source), ingest);
});

// A `[CTM] …` machine notice is CTM machine text, so the phone's live-terminal label is a delivery
// label, never "You" — the same reading message-origin/session-history/ingest give it.
test('a [CTM] machine notice is labelled a session delivery, not the owner', () => {
  const notice = '[CTM] Delegated worker 0000aaaa stopped: report_ready. Read worker_status.';
  assert.equal(sessionDeliveryPromptLabel(notice), 'Session message');
  assert.equal(sessionDeliveryPromptLabel(wrapped(notice)), sessionDeliveryPromptLabel(notice));
  assert.equal(sessionDeliveryPromptLabel('I saw a [CTM] note mid-sentence'), '');
});
