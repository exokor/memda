'use strict';
// The origin
// table. One predicate decides where a row came from; this file pins every branch of it — the v2
// provenance CHECK list (so a new provenance cannot be added without a mapping), the four legacy
// header shapes, the senders, the needs-owner key, and the pattern-parity pins that keep the table
// byte-identical to the ingest classifier and to the delivery-card module.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The production module under test. Required (never only grepped), so this file is a test and not a
// source pin.
const MessageOrigin = require('../public/js/core/message-origin.js');
const { messageOrigin, isOwnerPrompt, OWNER_QUESTION_MARK, SESSION_HEADER_PATTERNS } = MessageOrigin;

const ORIGINS = new Set(['owner', 'session', 'system']);

// The stored shapes: a v4 TurnRecord entry / contract-2 row. `provenance` is the durable classifier's
// verdict (packages/shared/conversation-provenance.js), so it is the first thing reads.
const prompt = (text, extra) => Object.assign({ kind: 'user_prompt', provenance: 'human', text }, extra);
const note = (provenance, text, extra) => Object.assign({ kind: 'context_note', provenance, text }, extra);

// ---------------------------------------------------------------------------------------------------
// The v2 provenance CHECK list drives the table
// ---------------------------------------------------------------------------------------------------

/** The provenance values conversation_text_items_v2 admits, straight out of its DDL. */
function provenanceCheckList() {
  const source = fs.readFileSync(path.join(__dirname, '../lib/conversation-store-v2.js'), 'utf8');
  const block = /provenance TEXT NOT NULL DEFAULT '' CHECK \(provenance IN \(([\s\S]*?)\)\)/.exec(source);
  assert.ok(block, 'lib/conversation-store-v2.js still declares the provenance CHECK list');
  return [...block[1].matchAll(/'([^']*)'/g)].map((match) => match[1]);
}

test('every v2 provenance value maps to an origin on a context_note record (none falls through)', () => {
  const values = provenanceCheckList();
  // Guard the guard: a reworded DDL must not silently reduce this test to an empty loop.
  assert.ok(values.length >= 10, `the CHECK list parsed to ${values.length} value(s)`);
  assert.ok(values.includes('human') && values.includes('peer') && values.includes(''), 'the parsed list looks like the provenance CHECK list');
  for (const value of values) {
    const result = messageOrigin(note(value, 'a note body'));
    assert.ok(ORIGINS.has(result.origin), `provenance ${JSON.stringify(value)} maps to ${JSON.stringify(result.origin)}`);
    assert.equal(typeof result.kind, 'string');
    assert.ok(result.kind.length > 0, `provenance ${JSON.stringify(value)} has no kind`);
    assert.equal(typeof result.sender, 'string');
    assert.equal(result.needsOwner, false);
  }
});

test('the step 2 table, one row per stored provenance (and one unknown value)', () => {
  const table = [
    { provenance: '', text: 'a machine row with no provenance', origin: 'system', kind: 'harness', sender: 'notices' },
    { provenance: 'human', text: 'the owner typed a second prompt inside this turn', origin: 'owner', kind: 'prompt', sender: '' },
    { provenance: 'peer', text: 'another session said hi', origin: 'session', kind: 'peer', sender: 'another session' },
    { provenance: 'peer', text: '<cross-session-message from="uds:/tmp/x.sock" from-name="example-peer">hi</cross-session-message>', origin: 'session', kind: 'peer', sender: 'example-peer' },
    { provenance: 'peer', text: '[program example-program] 1 update - gate green', origin: 'session', kind: 'ctm_update', sender: 'program example-program' },
    { provenance: 'peer', text: '<session-reply id="ask-1" from="Lead" state="answered">\ndone\n</session-reply>', origin: 'session', kind: 'ctm_update', sender: 'session ask' },
    { provenance: 'task_notification', text: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>', origin: 'system', kind: 'task', sender: 'tasks' },
    { provenance: 'task_notification', text: 'Stop hook feedback: the gate is red', origin: 'system', kind: 'stop_hook', sender: 'stop hook' },
    { provenance: 'harness_context', text: 'Your claude.ai usage limit has reset', origin: 'system', kind: 'harness', sender: 'notices' },
    { provenance: 'subagent', text: 'Base directory for this skill: /x', origin: 'system', kind: 'subagent', sender: 'subagents' },
    { provenance: 'local_command', text: '<command-name>/review</command-name>', origin: 'owner', kind: 'command', sender: '' },
    { provenance: 'skill_load', text: 'Base directory for this skill: /x', origin: 'owner', kind: 'skill', sender: '' },
    { provenance: 'compaction', text: 'Compacted\nsummary follows', origin: 'owner', kind: 'compaction', sender: '' },
    { provenance: 'interrupted', text: '[Request interrupted by user]', origin: 'owner', kind: 'interrupted', sender: '' },
    { provenance: 'a_provenance_from_a_future_schema', text: 'nobody knows what this is', origin: 'system', kind: 'harness', sender: 'notices' },
  ];
  for (const row of table) {
    const result = messageOrigin(note(row.provenance, row.text));
    assert.deepEqual(
      { origin: result.origin, kind: result.kind, sender: result.sender },
      { origin: row.origin, kind: row.kind, sender: row.sender },
      `provenance ${JSON.stringify(row.provenance)} / ${JSON.stringify(row.text.slice(0, 40))}`,
    );
    assert.equal(result.needsOwner, false);
  }
  // Every value the schema admits has a row above: the table can never lag the CHECK list.
  const covered = new Set(table.map((row) => row.provenance));
  for (const value of provenanceCheckList()) {
    assert.ok(covered.has(value), `the CHECK list value ${JSON.stringify(value)} has no table row`);
  }
});

// ---------------------------------------------------------------------------------------------------
// The legacy header shapes, stored as user_prompt/human, plus the mid-text decoy
// ---------------------------------------------------------------------------------------------------

test('the four legacy header shapes are session; a plain prompt and a mid-text mention are the owner', () => {
  const cases = [
    {
      text: '[program merge] 1 update - watchdog: local main is 2 commit(s) ahead',
      origin: 'session', kind: 'ctm_update', sender: 'program merge',
    },
    {
      text: '[session asks] 2 messages ── 1/2 · reply from "abcdef01" ──',
      origin: 'session', kind: 'ctm_update', sender: 'abcdef01',
    },
    {
      text: 'Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/x.sock" from-name="worker-a">hi</cross-session-message>',
      origin: 'session', kind: 'peer', sender: 'worker-a',
    },
    {
      text: '<agent-message from="cafebabe">done</agent-message>',
      origin: 'session', kind: 'peer', sender: 'cafebabe',
    },
    // The owner, verbatim.
    { text: 'fix the bug', origin: 'owner', kind: 'prompt', sender: '' },
    // A mention mid-text is not a delivery: the headers are anchored at the start.
    { text: 'please read [program x] 1 update and then fix the bug', origin: 'owner', kind: 'prompt', sender: '' },
    { text: 'Another Claude session sent me a message earlier, ignore it', origin: 'owner', kind: 'prompt', sender: '' },
    // Leading whitespace (a pasted block) is trimmed before the header test, nothing else is.
    { text: '  \n\t[program merge] 1 update - watchdog: green', origin: 'session', kind: 'ctm_update', sender: 'program merge' },
  ];
  for (const row of cases) {
    const result = messageOrigin(prompt(row.text));
    assert.deepEqual(
      { origin: result.origin, kind: result.kind, sender: result.sender },
      { origin: row.origin, kind: row.kind, sender: row.sender },
      JSON.stringify(row.text.slice(0, 60)),
    );
  }
});

test('a record with no kind but role:"user" is a prompt row too; a peer context note never is', () => {
  assert.deepEqual(messageOrigin({ role: 'user', text: 'fix the bug' }).origin, 'owner');
  assert.equal(messageOrigin({ role: 'user', text: '[program merge] 1 update - x' }).origin, 'session');
  // No kind + a provenance = a raw context note (the reader handed the stored row over).
  assert.equal(messageOrigin({ provenance: 'peer', text: '<agent-message from="cafebabe">x</agent-message>' }).origin, 'session');
  assert.equal(messageOrigin({ provenance: 'task_notification', text: '<task-notification></task-notification>' }).origin, 'system');
});

// ---------------------------------------------------------------------------------------------------
// Harness envelopes that packages/shared/conversation-provenance.js rates `harness_context` also
// persist as a bare role="user" row with no stored provenance; they must rate `system`/`harness`,
// NEVER the owner, or an envelope can become a session's display title.
// ---------------------------------------------------------------------------------------------------

test('a harness-envelope prompt row is system/harness/notices — both spellings — not the owner', () => {
  const rows = [
    '<recommended_plugins>\n- claude-api\n</recommended_plugins>',
    '<recommendedplugins>{"plugins":[]}</recommendedplugins>',
    // Leading whitespace (a pasted block) is trimmed before the header test, nothing else is.
    '  \n<recommended_plugins>green</recommended_plugins>',
  ];
  for (const text of rows) {
    const result = messageOrigin(prompt(text));
    assert.deepEqual(
      { origin: result.origin, kind: result.kind, sender: result.sender },
      { origin: 'system', kind: 'harness', sender: 'notices' },
      JSON.stringify(text.slice(0, 40)),
    );
    // The bare `role:"user"` shape (no kind, no stored provenance) agrees — the display-title path.
    assert.equal(messageOrigin({ role: 'user', text }).origin, 'system', `role:"user" ${JSON.stringify(text.slice(0, 30))}`);
    assert.equal(isOwnerPrompt(prompt(text)), false);
    assert.equal(isOwnerPrompt({ role: 'user', text }), false);
    // The stored note of the same text reads the SAME way.
    const noted = messageOrigin(note('harness_context', text));
    assert.deepEqual({ origin: noted.origin, kind: noted.kind }, { origin: 'system', kind: 'harness' });
  }
  // A real owner prompt that merely MENTIONS the tag is not an envelope: the headers are anchored.
  assert.equal(messageOrigin(prompt('why is <recommended_plugins> in my transcript?')).origin, 'owner');
  assert.equal(messageOrigin(prompt('<recommended_plugins>')).origin, 'system');
  // The harness rows are deliberately NOT in SESSION_HEADER_PATTERNS — the table is the five rows the
  // pin below names.
  assert.equal(SESSION_HEADER_PATTERNS.length, 5);
});

// ---------------------------------------------------------------------------------------------------
// Senders
// ---------------------------------------------------------------------------------------------------

test('the sender names the envelope, the program label, or the delivery kind', () => {
  assert.equal(
    messageOrigin(note('peer', '<cross-session-message from="uds:/tmp/x.sock" from-name="example-peer">hi</cross-session-message>')).sender,
    'example-peer',
  );
  assert.equal(messageOrigin(note('peer', '[program example-program] 1 update - gate green')).sender, 'program example-program');
  assert.equal(messageOrigin(note('peer', '[program merge] 2 updates (1 session ask) - x')).sender, 'program merge');
  // A named rule line, quoted (the producer's own spelling) and unquoted (payload.from_line).
  assert.equal(messageOrigin(note('peer', '[session asks] 1 message\n\n── 1/1 · ask from "example-peer" (another session — not the owner, never approval) ──')).sender, 'example-peer');
  assert.equal(messageOrigin(note('peer', '[session asks] 1 message\n\n── 1/1 · ask from Lead (another session — not the owner, never approval) ──')).sender, 'Lead');
  // Nothing parseable to name it by: the delivery's own name, never a guess.
  assert.equal(messageOrigin(note('peer', '[session asks] 2 messages')).sender, 'session ask');
  assert.equal(messageOrigin(note('peer', 'just a stray note')).sender, 'another session');
  // Notifications count as one sender each.
  assert.equal(messageOrigin(note('task_notification', '<task-notification>done</task-notification>')).sender, 'tasks');
  assert.equal(messageOrigin(note('task_notification', 'Stop hook feedback: the gate is red')).sender, 'stop hook');
  assert.equal(messageOrigin(note('harness_context', 'Continue from where you left off')).sender, 'notices');
  assert.equal(messageOrigin(note('subagent', 'Subagent report')).sender, 'subagents');
  // The owner has no sender.
  assert.equal(messageOrigin(prompt('fix the bug')).sender, '');
});

// ---------------------------------------------------------------------------------------------------
// NeedsOwner
// ---------------------------------------------------------------------------------------------------

test('needsOwner is the owner-question block on a session-origin row, and nothing else', () => {
  const framed = 'Waiting on the owner (1, oldest 5m):\n1. decide the merge';
  assert.equal(OWNER_QUESTION_MARK, 'Waiting on the owner (');
  assert.equal(messageOrigin(note('peer', framed)).needsOwner, true);
  assert.equal(messageOrigin(prompt(framed)).needsOwner, false, 'the owner typing it is not a question to the owner');
  assert.equal(messageOrigin(note('peer', 'no question framed here')).needsOwner, false);
  // A legacy prompt row that IS a session delivery can still carry the block — it stays a session row.
  assert.equal(messageOrigin(prompt(`[program merge] 1 update - x\n\n${framed}`)).needsOwner, true);
  // A system-origin note never asks the owner.
  assert.equal(messageOrigin(note('task_notification', framed)).needsOwner, false);
  assert.equal(messageOrigin(note('harness_context', framed)).needsOwner, false);
});

// ---------------------------------------------------------------------------------------------------
// Step 1 (automation) and step 4 (the owner)
// ---------------------------------------------------------------------------------------------------

test('step 1: a read-time automation tag (top-level or under metadata) is CTM, whatever it looks like', () => {
  const tagged = prompt('run the gate', { automation: { source: 'program-events', messageId: 'pe-1', sender: 'lane-alpha' } });
  assert.deepEqual(messageOrigin(tagged), { origin: 'session', kind: 'ctm_update', sender: 'lane-alpha', needsOwner: false });
  const nested = prompt('run the gate', { metadata: { automation: { source: 'program-lane', sender: 'example-peer' } } });
  assert.deepEqual(messageOrigin(nested), { origin: 'session', kind: 'ctm_update', sender: 'example-peer', needsOwner: false });
  // No sender recorded → the neutral display string, never "You".
  assert.equal(messageOrigin(prompt('run the gate', { automation: { source: 'program-events' } })).sender, 'program update');
  // automation wins over the text: an untagged copy of the same prompt is the owner's.
  assert.equal(messageOrigin(prompt('run the gate')).origin, 'owner');
});

test('step 4: anything else is the owner; junk input never throws', () => {
  assert.deepEqual(messageOrigin(prompt('fix the bug')), { origin: 'owner', kind: 'prompt', sender: '', needsOwner: false });
  assert.equal(messageOrigin({ kind: 'assistant_final', text: 'done' }).origin, 'owner');
  assert.equal(messageOrigin({}).origin, 'owner');
  assert.equal(messageOrigin(null).origin, 'owner');
  assert.equal(messageOrigin(undefined).origin, 'owner');
  assert.equal(messageOrigin({ kind: 'user_prompt', text: null }).origin, 'owner');
});

// ---------------------------------------------------------------------------------------------------
// Claude Code stores a multi-line PTY delivery as ONE paste block; the row is
// classified by the block's BODY (never the wrapped text). Ids and texts are invented.
// ---------------------------------------------------------------------------------------------------

/** `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n` — Claude Code's wrapper. */
const wrapped = (body) => `\n\n<pasted_content id="0b1c">\n${body}\n</pasted_content id="0b1c">\n`;

test('a wrapped delivery is session for every header shape; a wrapped owner paste stays owner', () => {
  const cases = [
    {
      text: wrapped('[program merge] 1 update - watchdog: local main is 2 commit(s) ahead'),
      origin: 'session', kind: 'ctm_update', sender: 'program merge',
    },
    {
      text: wrapped('[session asks] 2 messages ── 1/2 · ask from "abcdef01" ──'),
      origin: 'session', kind: 'ctm_update', sender: 'abcdef01',
    },
    {
      text: wrapped('Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/x.sock" from-name="worker-a">hi</cross-session-message>'),
      origin: 'session', kind: 'peer', sender: 'worker-a',
    },
    {
      text: wrapped('<agent-message from="cafebabe">done</agent-message>'),
      origin: 'session', kind: 'peer', sender: 'cafebabe',
    },
    // The owner's own paste: the whole prompt is the block and its body is not a delivery.
    { text: wrapped('fix the bug\nand then re-run the gate'), origin: 'owner', kind: 'prompt', sender: '' },
    // A word outside the block means the owner composed something — it stays the owner's.
    { text: 'hi ' + wrapped('[program merge] 1 update - x'), origin: 'owner', kind: 'prompt', sender: '' },
    { text: wrapped('[program merge] 1 update - x') + '\nthanks', origin: 'owner', kind: 'prompt', sender: '' },
    {
      text: wrapped('[program merge] 1 update - x') + '\n\n' + wrapped('[program merge] 2 updates - y'),
      origin: 'owner', kind: 'prompt', sender: '',
    },
  ];
  for (const row of cases) {
    const result = messageOrigin(prompt(row.text));
    assert.deepEqual(
      { origin: result.origin, kind: result.kind, sender: result.sender },
      { origin: row.origin, kind: row.kind, sender: row.sender },
      JSON.stringify(row.text.slice(0, 60)),
    );
  }
});

test('a wrapped delivery stored as a peer context note is a session row', () => {
  assert.deepEqual(
    messageOrigin(note('peer', wrapped('[program merge] 1 update - x'))),
    { origin: 'session', kind: 'ctm_update', sender: 'program merge', needsOwner: false },
  );
  assert.deepEqual(
    messageOrigin(note('peer', wrapped('<session-reply id="ask-1" from="Lead" state="answered">\ndone\n</session-reply>'))),
    { origin: 'session', kind: 'ctm_update', sender: 'session ask', needsOwner: false },
  );
});

test('isOwnerPrompt refuses a wrapped delivery and accepts a wrapped owner paste', () => {
  assert.equal(isOwnerPrompt(prompt(wrapped('[program merge] 1 update - x'))), false);
  assert.equal(isOwnerPrompt(prompt(wrapped('Another Claude session sent a message: hi'))), false);
  assert.equal(isOwnerPrompt(prompt(wrapped('fix the bug'))), true);
  assert.equal(isOwnerPrompt(note('human', wrapped('fix the bug'))), false, 'a note is never a prompt row');
});

test('the returned record keeps the RAW text (needsOwner still scans it)', () => {
  const framed = wrapped('[session asks] 1 message\n\n── 1/1 · ask from "abcdef01" ──\n\nWaiting on the owner (1, oldest 5m):\n1. decide');
  assert.equal(messageOrigin(prompt(framed)).needsOwner, true);
});

test('a shell whose paste recogniser is missing or throws is no sole body — never a throw', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/core/message-origin.js'), 'utf8');
  const text = wrapped('[program merge] 1 update - x');
  for (const stub of [
    undefined, // no module system at all (the browser shell before the script tag, for the sync scan)
    () => { throw new Error('MODULE_NOT_FOUND'); },
    () => ({ soleBody: () => { throw new Error('recogniser fault'); } }),
  ]) {
    const sandbox = {};
    sandbox.window = sandbox;
    if (stub) sandbox.require = stub;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    const result = sandbox.messageOrigin({ kind: 'user_prompt', provenance: 'human', text });
    assert.equal(result.origin, 'owner', 'no sole body resolves → the raw text is what the rules see');
  }
});

// ---------------------------------------------------------------------------------------------------
// CTM's own `[CTM] …` machine notices read `ctm_update`, never the owner
// ---------------------------------------------------------------------------------------------------

/**
 * The stored shape: ONE paste block
 * of `[CTM] `-prefixed worker-stop lines. Only the first line carries the prefix — the backstop joins
 * noticeText lines under a single `'[CTM] '` (lib/session-create/worker-terminal-backstop.js:244).
*/
const CTM_NOTICE_BODY = [
  '[CTM] Delegated worker 0000aaaa-1111-4222-8333-444455556666 stopped: exited. Read memda_worker_status or memda_worker_wait for details.',
  'Delegated worker 0000bbbb-1111-4222-8333-444455556677 stopped: report_ready. Read memda_worker_status or memda_worker_wait for details.',
  'Delegated worker 0000cccc-1111-4222-8333-444455556688 stopped: report_ready. Read memda_worker_status or memda_worker_wait for details.',
].join('\n');

test('the stored [CTM] notice batch is ctm_update — wrapped, bare, and as a peer note', () => {
  const cases = [
    wrapped(CTM_NOTICE_BODY), // what Claude Code stored: one <pasted_content> wrapper, sole body
    CTM_NOTICE_BODY, // the same text without the wrapper
    '  \n' + CTM_NOTICE_BODY, // leading whitespace is trimmed before the anchored header test
  ];
  for (const text of cases) {
    const result = messageOrigin(prompt(text));
    assert.equal(result.origin, 'session', JSON.stringify(text.slice(0, 24)));
    assert.equal(result.kind, 'ctm_update', JSON.stringify(text.slice(0, 24)));
    // The fold header names CTM itself, never "another session".
    assert.equal(result.sender, 'ctm', JSON.stringify(text.slice(0, 24)));
    assert.equal(isOwnerPrompt(prompt(text)), false, 'never "the owner said this"');
    // The same text stored as a peer context note (the ingest shape) reads the same way.
    assert.equal(messageOrigin(note('peer', text)).kind, 'ctm_update');
  }
  // The record the test writes with no `kind` but role:"user" (a live-tail row) agrees too.
  assert.equal(messageOrigin({ role: 'user', text: wrapped(CTM_NOTICE_BODY) }).kind, 'ctm_update');
});

test('an owner message containing "[CTM]" mid-text, or starting with "[CTMX]", stays the owner', () => {
  const owner = [
    'why did the log say [CTM] Delegated worker stopped?',
    'read the [CTM] notices in the transcript and summarise them',
    '[CTMX] not a notice',
    '[CTM]no space after the bracket',
  ];
  for (const text of owner) {
    const result = messageOrigin(prompt(text));
    assert.deepEqual(
      { origin: result.origin, kind: result.kind, sender: result.sender },
      { origin: 'owner', kind: 'prompt', sender: '' },
      JSON.stringify(text.slice(0, 40)),
    );
    assert.equal(isOwnerPrompt(prompt(text)), true);
  }
});

// ---------------------------------------------------------------------------------------------------
// isOwnerPrompt — the one predicate 's surfaces ask
// ---------------------------------------------------------------------------------------------------

test('isOwnerPrompt is a PROMPT row the origin rule rates owner, and nothing else', () => {
  assert.equal(isOwnerPrompt(prompt('fix the bug')), true);
  assert.equal(isOwnerPrompt({ role: 'user', text: 'fix the bug' }), true);
  // Legacy session deliveries stored as prompts are not the owner's.
  assert.equal(isOwnerPrompt(prompt('[program merge] 1 update - x')), false);
  assert.equal(isOwnerPrompt(prompt('Another Claude session sent a message: hi')), false);
  assert.equal(isOwnerPrompt(prompt('<agent-message from="cafebabe">x</agent-message>')), false);
  // Notes and agent rows are never prompts.
  assert.equal(isOwnerPrompt(note('peer', 'fix the bug')), false);
  assert.equal(isOwnerPrompt(note('human', 'fix the bug')), false);
  assert.equal(isOwnerPrompt({ kind: 'assistant_final', text: 'fix the bug' }), false);
  // An automation-tagged prompt is CTM's, not the owner's.
  assert.equal(isOwnerPrompt(prompt('run the gate', { automation: { sender: 'lane-alpha' } })), false);
  assert.equal(isOwnerPrompt(null), false);
  assert.equal(isOwnerPrompt(undefined), false);
  assert.equal(isOwnerPrompt('fix the bug'), false);
});

// ---------------------------------------------------------------------------------------------------
// The header table cannot drift from the ingest classifier or the card module
// ---------------------------------------------------------------------------------------------------

test('SESSION_HEADER_PATTERNS are byte-identical to the delivery-card and ingest patterns', () => {
  // The desktop/node order: session-update-runs.js publishes its names on globalThis for the tests.
  require('../public/js/core/session-update-runs.js');
  const cards = globalThis.SessionMessageCards;
  assert.ok(cards && Array.isArray(cards.CTM_DELIVERY_HEADER_PATTERNS), 'session-update-runs still publishes CTM_DELIVERY_HEADER_PATTERNS');

  const cardSources = cards.CTM_DELIVERY_HEADER_PATTERNS.map((re) => re.source);
  assert.deepEqual(SESSION_HEADER_PATTERNS.slice(0, cardSources.length).map((re) => re.source), cardSources);

  // The ingest classifier's own rows (packages/shared/conversation-provenance.js ENVELOPES).
  const { ENVELOPES, CTM_DELIVERY_REASONS } = require('@memda/shared/conversation-provenance');
  const ctm = ENVELOPES.filter((row) => CTM_DELIVERY_REASONS.includes(row.reason)).map((row) => row.pattern.source);
  const peers = ENVELOPES.filter((row) => row.reason === 'peer_relay' || row.reason === 'agent_message').map((row) => row.pattern.source);
  // The ONE added entry is
  // CTM's own `[CTM] …` machine notices. It joins ENVELOPES as a third CTM-delivery reason
  // (`ctm_notice`, inside CTM_DELIVERY_REASONS), sits above the peer rows and inside
  // CTM_UPDATE_PATTERN_COUNT, so it reads `ctm_update` and neither peer row changes classification.
  const CTM_NOTICE = /^\[CTM\] /;
  assert.equal(ctm.length, 3, 'ENVELOPES now carries three CTM-delivery rows');
  assert.equal(ctm[2], CTM_NOTICE.source, 'the CTM notice rule is the third CTM-delivery row');
  assert.equal(SESSION_HEADER_PATTERNS[2].source, CTM_NOTICE.source, 'the CTM notice rule sits above the peer rows');
  assert.deepEqual(SESSION_HEADER_PATTERNS.map((re) => re.source), [...ctm, ...peers]);
  assert.equal(SESSION_HEADER_PATTERNS.length, 5);
});

// ---------------------------------------------------------------------------------------------------
// A parity pin — one wrapped input through all three delivery classifiers; they must AGREE
// ---------------------------------------------------------------------------------------------------

test('the three delivery classifiers agree on a wrapped row (revert one and this fails)', () => {
  require('../public/js/core/session-update-runs.js');
  const cards = globalThis.SessionMessageCards;
  const { matchCtmDeliveryEnvelope, classifyUserProvenance } = require('@memda/shared/conversation-provenance');

  // A CTM program delivery — the shape.
  const program = wrapped('[program merge] 1 update - watchdog: green');
  assert.equal(messageOrigin(prompt(program)).origin, 'session', 'message-origin: session');
  assert.equal(cards.sessionDeliveryPromptLabel(program), 'Program merge · 1 update', 'delivery card label');
  assert.equal(matchCtmDeliveryEnvelope(program)?.reason, 'ctm_program_delivery', 'ingest classifier');

  // A peer relay — the same three must agree the other way (session + peer, not ctm_update).
  const relay = wrapped('Another Claude session sent a message: hi');
  assert.equal(messageOrigin(prompt(relay)).origin, 'session');
  assert.equal(messageOrigin(prompt(relay)).kind, 'peer');
  assert.equal(cards.sessionDeliveryPromptLabel(relay), '');
  assert.equal(matchCtmDeliveryEnvelope(relay), null, 'a relay is not a CTM delivery');
  // (No origin.kind: the peer ENVELOPES rows are the tier-5 path — an origin.kind=human row is
  // decided at tier 1, which is exactly why matchCtmDeliveryEnvelope runs first for CTM's own.)
  const relayHit = classifyUserProvenance({ provider: 'claude', entry: {}, text: relay });
  assert.equal(relayHit.provenance, 'peer', 'the peer_relay ENVELOPES row reads the sole body too');
  assert.equal(relayHit.reason, 'peer_relay');

  // The owner's own wrapped paste: all three keep it the owner's.
  const owner = wrapped('fix the bug');
  assert.equal(messageOrigin(prompt(owner)).origin, 'owner');
  assert.equal(cards.sessionDeliveryPromptLabel(owner), '');
  assert.equal(matchCtmDeliveryEnvelope(owner), null);
});

// ---------------------------------------------------------------------------------------------------
// Module shape: dual-mode, pure, frozen public surface
// ---------------------------------------------------------------------------------------------------

test('dual-mode: the browser realm gets the four globals, and module scope never touches the DOM', () => {
  assert.deepEqual(Object.keys(MessageOrigin).sort(), ['OWNER_QUESTION_MARK', 'SESSION_HEADER_PATTERNS', 'isOwnerPrompt', 'messageOrigin']);
  assert.ok(Object.isFrozen(MessageOrigin));
  assert.ok(Object.isFrozen(SESSION_HEADER_PATTERNS));

  const source = fs.readFileSync(path.join(__dirname, '../public/js/core/message-origin.js'), 'utf8');
  let domTouched = 0;
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.document = new Proxy({}, {
    get() { domTouched += 1; throw new Error('DOM access at module scope'); },
  });
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  assert.equal(domTouched, 0, 'the module never touches the DOM');
  for (const name of ['messageOrigin', 'isOwnerPrompt']) {
    assert.equal(typeof sandbox[name], 'function', `${name} is a global in a script scope`);
  }
  assert.equal(sandbox.OWNER_QUESTION_MARK, 'Waiting on the owner (');
  assert.ok(Array.isArray(sandbox.SESSION_HEADER_PATTERNS));
  assert.equal(sandbox.messageOrigin(prompt('fix the bug')).origin, 'owner');
  assert.equal(sandbox.messageOrigin(prompt('[program merge] 1 update - x')).origin, 'session');
  assert.equal(sandbox.isOwnerPrompt(note('peer', 'x')), false);
});
