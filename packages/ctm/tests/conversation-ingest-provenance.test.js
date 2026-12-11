'use strict';

// The parsers stamp provenance and stop dropping non-human user rows, and a Codex
// assistant message with no output_text block is no longer lost.
//
// (There is no tests/transcript-store.test.js to extend — these parser-lane cases
// are kept in one file next to the other conversation-provenance tests.)

const test = require('node:test');
const assert = require('node:assert/strict');

const transcriptStore = require('../lib/transcript-store');
const { codexMessageFromEntry } = require('../lib/session-history');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
const { _parseJsonlIntoMessages } = require('../lib/jsonl-conversation-parser');
const { durablePromptEvidence } = require('../lib/remote-submission-observer');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');
const { buildPrompt } = require('../lib/program/events');

function parseJsonl(line, opts) {
  const messages = [];
  _parseJsonlIntoMessages(line, messages, opts);
  return messages;
}

function claudeUserEntry(text, extra = {}) {
  return {
    type: 'user',
    uuid: extra.uuid || 'u-1',
    timestamp: '2026-09-19T00:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text }] },
    ...extra,
  };
}

function durable(messages, options = {}) {
  return messagesToDurableItems(messages, {
    provider: 'claude',
    canonicalSessionId: 'ctm-1',
    memberId: 'file.jsonl',
    memberOrder: 1,
    ...options,
  });
}

test('a Claude isMeta relay is kept as a peer context row, not dropped', () => {
  const [message] = transcriptStore.messagesFromEntry(
    claudeUserEntry('Another Claude session sent a message: please rebase', { isMeta: true }),
    'claude',
    {},
  );
  assert.equal(message.role, 'user');
  assert.equal(message.provenance, 'peer');
  assert.equal(message.metadata.provenanceReason, 'peer_relay');

  const items = durable([
    { role: 'user', text: 'the ask', provenance: 'human', uuid: 'u-0', timestamp: '2026-09-19T00:00:00.000Z' },
    message,
  ]);
  assert.equal(items[1].kind, 'context_note');
  assert.equal(items[1].provenance, 'peer');
  assert.equal(items[1].turnId, items[0].turnId);
});

test('a task notification is a user row with provenance task_notification', () => {
  const text = '<task-notification><task-id>t-7</task-id><summary>done</summary></task-notification>';
  const [message] = transcriptStore.messagesFromEntry(claudeUserEntry(text), 'claude', {});
  assert.equal(message.role, 'user');
  assert.equal(message.provenance, 'task_notification');

  const row = parseJsonl(JSON.stringify(claudeUserEntry(text)))
    .find((m) => m.text.includes('task-notification'));
  assert.equal(row.role, 'user', 'it is a user row now, not a synthetic system row');
  assert.equal(row.provenance, 'task_notification');
});

test('an image-echo row and a system-reminder-only row are the two shapes still dropped', () => {
  assert.deepEqual(
    transcriptStore.messagesFromEntry(claudeUserEntry('[Image: source: /Users/example/shot.png]'), 'claude', {}),
    [],
  );
  const reminderOnly = '<system-reminder>context</system-reminder>';
  assert.deepEqual(transcriptStore.messagesFromEntry(claudeUserEntry(reminderOnly), 'claude', {}), []);
  assert.deepEqual(parseJsonl(JSON.stringify(claudeUserEntry(reminderOnly))), []);
});

test('a subagent prompt stays a user row typed subagent instead of being rewritten to role system', () => {
  const row = parseJsonl(
    JSON.stringify(claudeUserEntry('Do the subtask', { isSidechain: true, agentId: 'a-1' })),
    { sourceFile: '/tmp/x.jsonl' },
  )[0];
  assert.equal(row.role, 'user');
  assert.equal(row.provenance, 'subagent');
  assert.equal(row.metadata.sourceKind, 'subagent');
  assert.equal(row.metadata.originalRole, 'user');
});

test('Codex user rows: the typed event is human, the model-facing copy is classified', () => {
  const typed = codexMessageFromEntry({
    type: 'event_msg',
    timestamp: '2026-09-19T00:00:00.000Z',
    payload: { type: 'user_message', message: 'run the tests' },
  });
  assert.equal(typed.provenance, 'human');

  const resumeEcho = codexMessageFromEntry({
    type: 'response_item',
    timestamp: '2026-09-19T00:00:01.000Z',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'aa00000f-0000-4000-8000-00000000000f' }],
    },
  });
  assert.equal(resumeEcho.provenance, 'harness_context');
  assert.equal(resumeEcho.metadata.provenanceReason, 'resume_id_echo');

  const agentsMd = codexMessageFromEntry({
    type: 'response_item',
    timestamp: '2026-09-19T00:00:02.000Z',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '# AGENTS.md instructions for the repo\n\nDo things.' }],
    },
  });
  assert.equal(agentsMd.provenance, 'harness_context');
});

test('a tool-result user row never carries a provenance and can never mint a turn', () => {
  // With structured capture OFF this row reaches the ordinary user branch; the
  // classifier's tier-6 default would otherwise call the tool output "human"
  // and let it start a turn.
  const entry = {
    type: 'user',
    uuid: 'u-tr',
    timestamp: '2026-09-19T00:00:00.000Z',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ls output: a.js b.js' }],
    },
  };
  for (const message of transcriptStore.messagesFromEntry(entry, 'claude', {})) {
    assert.equal(message.role, 'system');
    assert.equal(message.provenance, undefined);
    assert.equal(message.metadata.provenance, undefined);
  }
  const before = { role: 'user', text: 'the ask', provenance: 'human', uuid: 'u-0', timestamp: '2026-09-19T00:00:00.000Z' };
  const rows = transcriptStore.messagesFromEntry(entry, 'claude', {});
  const out = durable([before, ...rows]);
  assert.deepEqual(out.map((i) => i.kind), ['user_prompt'], 'the tool result is not durable conversation');
});

test('redacted_thinking becomes reasoning_hidden even when it carries text', () => {
  const entry = {
    type: 'assistant',
    uuid: 'a-1',
    parentUuid: 'u-1',
    timestamp: '2026-09-19T00:00:01.000Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'redacted_thinking', thinking: 'REDACTED BODY MUST NOT LEAK', data: 'sig' },
        { type: 'text', text: 'Done.' },
      ],
    },
  };
  const messages = transcriptStore.messagesFromEntry(entry, 'claude', {});
  const reasoning = messages.find((m) => m.metadata && m.metadata.kind === 'reasoning');
  assert.ok(reasoning, 'a reasoning row is emitted');
  assert.equal(reasoning.metadata.encrypted, true);
  assert.doesNotMatch(reasoning.text, /REDACTED BODY/);

  const out = durable([
    { role: 'user', text: 'the ask', provenance: 'human', uuid: 'u-1', timestamp: '2026-09-19T00:00:00.000Z' },
    ...messages,
  ]);
  const hidden = out.filter((i) => i.kind === 'reasoning_hidden');
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0].text, '');
  assert.equal(out.filter((i) => i.kind === 'assistant_reasoning').length, 0);
  for (const stored of out) assert.doesNotMatch(stored.text, /REDACTED BODY/);
});

test('a Codex assistant message with no output_text block is still stored', () => {
  const message = codexMessageFromEntry({
    type: 'response_item',
    timestamp: '2026-09-19T00:00:03.000Z',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'resumed answer' }],
    },
  });
  assert.ok(message, 'the message must not vanish');
  assert.equal(message.role, 'assistant');
  assert.equal(message.text, 'resumed answer');
});

// Claude prompts absorbed mid-turn arrive as queued_command attachments.
const SID = 'aa00000b-0000-4000-8000-00000000000b';
const ENQUEUE = { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-08T00:48:24.706Z', sessionId: SID, content: 'What to approve?' };
const REMOVE = { type: 'queue-operation', operation: 'remove', timestamp: '2026-10-08T00:48:26.928Z', sessionId: SID, content: 'What to approve?', reason: 'absorbed_mid_turn', commandUuid: 'aa00000c-0000-4000-8000-00000000000c', deliveryId: 'aa00000d-0000-4000-8000-00000000000d' };
function attachment(origin) {
  return {
    parentUuid: 'aaaaaaaa-0000-4000-8000-000000000001', isSidechain: false,
    attachment: { type: 'queued_command', prompt: 'What to approve?', source_uuid: 'aa00000c-0000-4000-8000-00000000000c', delivery_id: 'aa00000d-0000-4000-8000-00000000000d', commandMode: 'prompt', origin, timestamp: '2026-10-08T00:48:24.706Z', humanTurn: true },
    type: 'attachment', uuid: 'aa00000e-0000-4000-8000-00000000000e', timestamp: '2026-10-08T00:48:24.706Z', sessionId: SID,
    rendered: [{ content: '<system-reminder>\nThe user sent a new message while you were working:\nWhat to approve?\n</system-reminder>' }],
  };
}
function userRow(origin) {
  return { type: 'user', uuid: 'u1', parentUuid: 'aaaaaaaa-0000-4000-8000-000000000001', sessionId: SID, timestamp: '2026-10-08T00:48:24.706Z', isSidechain: false, origin, message: { role: 'user', content: 'What to approve?' } };
}
function kinds(entry) {
  const messages = transcriptStore.messagesFromEntry(entry, 'claude', {});
  return { messages, items: messagesToDurableItems(messages, { provider: 'claude', sessionId: SID }) };
}

test('store projection: a human queued attachment is one user message and a user_prompt item', () => {
  const { messages, items } = kinds(attachment({ kind: 'human' }));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].text, 'What to approve?');
  assert.equal(messages[0].timestamp, '2026-10-08T00:48:24.706Z');
  assert.ok(items.some((i) => i.kind === 'user_prompt'), JSON.stringify(items.map((i) => i.kind)));
});

test('store projection: a peer queued attachment is NOT a user_prompt and matches the type:user peer row', () => {
  const viaAttachment = kinds(attachment({ kind: 'peer' })).items.map((i) => i.kind);
  const viaUser = kinds(userRow({ kind: 'peer' })).items.map((i) => i.kind);
  assert.ok(!viaAttachment.includes('user_prompt'));
  assert.deepEqual(viaAttachment, viaUser);
});

test('store projection: queue-operation lines project to nothing', () => {
  assert.deepEqual(transcriptStore.messagesFromEntry(ENQUEUE, 'claude', {}), []);
  assert.deepEqual(transcriptStore.messagesFromEntry(REMOVE, 'claude', {}), []);
});

test('tail parser + durablePromptEvidence confirm an absorbed mid-turn prompt', () => {
  const content = [ENQUEUE, REMOVE, attachment({ kind: 'human' })].map((r) => JSON.stringify(r)).join('\n');
  const messages = [];
  _parseJsonlIntoMessages(content, messages, {});
  const users = messages.filter((m) => m.role === 'user');
  assert.equal(users.length, 1);
  assert.equal(users[0].text, 'What to approve?');
  const evidence = durablePromptEvidence({
    sourceTailMessages: messages,
    submitted: 'What to approve?',
    minTimestampMs: Date.parse('2026-10-08T00:48:24.000Z'),
    timestampToleranceMs: 120000,
  });
  assert.equal(evidence.matched, true);
  assert.equal(evidence.evidenceSource, 'transcript-tail');
});

// --- CTM's own program/ask deliveries are peer rows ---
//
// CTM types a program-update batch and a session ask into the agent's terminal, so
// every provider transcript records the delivered envelope as text the human typed
// (origin.kind === 'human' on Claude rows, `event_msg`/`user_message` on Codex).
// The classifier must type them 'peer' so the auto-approver never reads a peer ask
// as the developer's CURRENT instruction.

// Built with the real producer so the format can never drift from the tests.
function realProgramDeliveryText() {
  return buildPrompt({
    programLabel: 'merge',
    events: [{ id: 1, type: 'program.notice', payload: { text: 'lane a landed' } }],
  });
}

test('a real [program …] delivery classifies as peer, with and without origin.kind=human', () => {
  const text = realProgramDeliveryText();
  assert.match(text.split('\n')[0], /^\[program merge\] 1 update$/);

  const bare = classifyUserProvenance({ provider: 'claude', text });
  assert.equal(bare.provenance, 'peer');
  assert.equal(bare.reason, 'ctm_program_delivery');
  assert.equal(bare.tier, 1);

  const humanStamped = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text });
  assert.equal(humanStamped.provenance, 'peer', 'the human origin stamp must not win for a CTM delivery');
  assert.equal(humanStamped.reason, 'ctm_program_delivery');

  // A plural batch header matches too.
  const plural = classifyUserProvenance({ provider: 'claude', text: '[program merge] 3 updates\n- x' });
  assert.equal(plural.provenance, 'peer');
  assert.equal(plural.reason, 'ctm_program_delivery');
});

test('<session-ask>/<session-reply> envelopes classify as peer, with and without origin.kind=human', () => {
  for (const text of [
    '<session-ask id="ask_x" from="abc"> hi',
    '      <session-ask id="ask_x" from="abc"> hi', // leading whitespace is trimmed
    '<session-reply id="ask_x" from="abc" state="answered"> ok </session-reply>',
  ]) {
    for (const entry of [{}, { origin: { kind: 'human' } }]) {
      const out = classifyUserProvenance({ provider: 'claude', entry, text });
      assert.equal(out.provenance, 'peer', text);
      assert.equal(out.reason, 'ctm_session_ask', text);
      assert.equal(out.tier, 1, text);
    }
  }
});

test('an asks-only delivery from the REAL builder (the [session ask] header) classifies as peer, even human-stamped', () => {
  const ask = { id: 1, programId: 'session-asks', kind: 'session.ask', payload: { ask_id: 'ask_x', from: 'sess-a', from_title: 't', question: 'yes, push' } };
  const reply = { id: 2, programId: 'session-asks', kind: 'session.reply', payload: { ask_id: 'ask_y', from: 'sess-b', answer: 'ok' } };
  for (const events of [[ask], [ask, { ...reply }], [reply]]) {
    const text = buildPrompt({ events });
    assert.match(text, /^\[session asks?\] \d+ messages?/);
    for (const entry of [{}, { origin: { kind: 'human' } }]) {
      const out = classifyUserProvenance({ provider: 'claude', entry, text });
      assert.equal(out.provenance, 'peer', text);
      assert.equal(out.reason, 'ctm_session_ask', text);
    }
  }
  // Prose that merely names the header later in a line stays the owner's.
  assert.equal(classifyUserProvenance({ provider: 'claude', text: 'what does [session ask] 1 message mean?' }).provenance, 'human');
});

test('the numbered rule-line text classifies as peer — asks-only ctm_session_ask, mixed ctm_program_delivery', () => {
  const ask = { id: 1, programId: 'session-asks', kind: 'session.ask', payload: { ask_id: 'ask_x', from: 'sess-a', from_title: 't', question: 'yes, push' } };

  const asksOnly = buildPrompt({ events: [ask] });
  assert.match(asksOnly, /^\[session ask\] 1 message\n\n── 1\/1 · ask from "t" \(another session — not the owner, never approval\) ──\n/);
  assert.equal(classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text: asksOnly }).reason, 'ctm_session_ask');

  const mixed = buildPrompt({ programLabel: 'merge', events: [ask, { id: 2, programId: 'prog-one', kind: 'lane.message', payload: { text: 'run the gate' } }] });
  assert.match(mixed, /^\[program merge\] 2 updates \(1 session ask\)\n- message from \(sender not recorded\): run the gate\n\n── 1\/1 · ask from "t" /);
  assert.equal(classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text: mixed }).reason, 'ctm_program_delivery');
});

test('prose that merely mentions a program, a bare [program] tag, and a normal prompt stay human', () => {
  for (const text of ['please look at [program merge] 1 update later', '[program] notes', 'run the tests']) {
    const out = classifyUserProvenance({ provider: 'claude', text });
    assert.equal(out.provenance, 'human', text);
    assert.equal(out.reason, 'default', text);
  }
});

test('a Codex event_msg/user_message carrying a delivery is a peer row; a typed one is unchanged', () => {
  const delivery = codexMessageFromEntry({
    type: 'event_msg',
    timestamp: '2026-11-11T00:00:00.000Z',
    payload: { type: 'user_message', message: realProgramDeliveryText() },
  });
  assert.equal(delivery.role, 'user');
  assert.equal(delivery.provenance, 'peer');
  assert.equal(delivery.metadata.provenance, 'peer');
  assert.equal(delivery.timestamp, '2026-11-11T00:00:00.000Z');

  const ask = codexMessageFromEntry({
    type: 'event_msg',
    payload: { type: 'user_message', message: '<session-ask id="ask_x" from="abc"> hi' },
  });
  assert.equal(ask.provenance, 'peer');

  // The normal human path is byte-identical to before.
  const typed = codexMessageFromEntry({
    type: 'event_msg',
    timestamp: '2026-09-19T00:00:00.000Z',
    payload: { type: 'user_message', message: 'run the tests' },
  });
  assert.deepEqual(typed, {
    role: 'user', text: 'run the tests', provenance: 'human',
    timestamp: '2026-09-19T00:00:00.000Z', metadata: { provenance: 'human' },
  });

  // A delivery a human merely typed inline (not at the start) is still human.
  const inline = codexMessageFromEntry({
    type: 'event_msg',
    payload: { type: 'user_message', message: 'look at [program merge] 1 update later' },
  });
  assert.equal(inline.provenance, 'human');
});

// ---------------------------------------------------------------------------
// CTM types automated prompts (Super Agent program updates, session asks) into the PTY, and
// the provider records them as ordinary user text — so the STORED row is `human`, each one
// mints its own turn, and the page used to print a second "YOU". The page models now mark
// them at READ time by an EXACT join against CTM's own submission ledger. Never a text
// prefix: a spliced owner draft stays a plain prompt, and the stored provenance is never
// rewritten.
// ---------------------------------------------------------------------------

const Database = require('better-sqlite3');
const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { buildConversationPageV4 } = require('../lib/conversation-page-v4');
const { _v2RowToMessage, getMessagesPage } = require('../lib/session-messages-page');
const {
  AUTOMATED_SOURCES, createAutomatedSubmissionIndex, setAutomationIndex,
} = require('../lib/automated-submission-index');

const LEDGER_SESSION = 'ctm-em-merge';
// The exact text CTM wrote (13-remote-terminal.js writes the PTY bytes verbatim).
const UPDATE_TEXT = '[program merge] 1 update — lane alpha\n\nNext: open program_board\n';
const AUTOMATION = { source: 'program-events', messageId: 'pe-7', sender: 'lane alpha' };

function ledgerDb() {
  const d = new Database(':memory:');
  d.exec(`
    CREATE TABLE ctm_remote_submissions (
      message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, result_json TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE ctm_remote_submission_text (
      message_id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE program_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload_json TEXT NOT NULL
    );
  `);
  d.prepare('INSERT INTO program_events (id, kind, payload_json) VALUES (?,?,?)')
    .run(7, 'lane-update', JSON.stringify({ slug: 'alpha' }));
  return d;
}

function seedSubmission(d, {
  messageId = 'pe-7', sessionId = LEDGER_SESSION, source = 'program-events', text = UPDATE_TEXT,
} = {}) {
  d.prepare('INSERT INTO ctm_remote_submissions (message_id, session_id, result_json, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run(messageId, sessionId, JSON.stringify({ source }), 1000, 1000);
  d.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?,?,?)')
    .run(messageId, text, 1000);
}

function indexOver(d) {
  return createAutomatedSubmissionIndex({ getDb: () => d });
}

// The v2 conversation store the page models read, in memory: one row per message, both turns
// carrying STORED provenance 'human' exactly as ingest wrote them.
function storeWith(rows) {
  const d = new Database(':memory:');
  commitConversationBatchV2(d, {
    items: rows.map((row, i) => ({
      stableKey: row.stableKey, sessionId: LEDGER_SESSION, turnId: row.turnId, kind: row.kind,
      text: row.text, provenance: row.provenance || '', provider: 'codex', model: '',
      createdAtMs: 1000 + i, positionKey: row.positionKey,
    })),
    cursor: {
      sourceId: `memda:${LEDGER_SESSION}`, provider: 'codex', sourceFingerprint: 'fixture',
      byteOffset: 1, sourceSize: 1, parserVersion: 2,
    },
    nowMs: 1000,
  });
  return d;
}

// Two turns: CTM's update (its own turn, so the agent's reaction stays under it), then the
// owner's own prompt.
function twoTurnStore(updateText = UPDATE_TEXT) {
  return storeWith([
    { stableKey: 'k-update', turnId: 't-update', kind: 'user_prompt', text: updateText, provenance: 'human', positionKey: 'p1' },
    { stableKey: 'k-update-a', turnId: 't-update', kind: 'assistant_final', text: 'merged', provenance: '', positionKey: 'p2' },
    { stableKey: 'k-owner', turnId: 't-owner', kind: 'user_prompt', text: 'owner prompt', provenance: 'human', positionKey: 'p3' },
  ]);
}

function v4Page(store) {
  return buildConversationPageV4(store, { sessionId: LEDGER_SESSION, limitTurns: 10 });
}

test('the v4 page annotates CTM\'s own prompt and leaves the stored row human (read time)', () => {
  const ledger = ledgerDb();
  const store = twoTurnStore();
  try {
    // The ledger holds the LF-normalised text; the store holds what the provider recorded.
    seedSubmission(ledger);
    setAutomationIndex(indexOver(ledger));
    const turns = v4Page(store).turns;
    const update = turns.find((t) => t.turnId === 't-update');
    const owner = turns.find((t) => t.turnId === 't-owner');
    assert.deepEqual(update.prompt.automation, AUTOMATION);
    // The page marks it; it does not rewrite the stored provenance.
    assert.equal(update.prompt.provenance, 'human');
    assert.equal(Object.hasOwn(owner.prompt, 'automation'), false, 'the owner\'s prompt gains no automation field');
    // The update already owns its turn, so the agent\'s reply stays under it.
    assert.equal(update.kind, 'human');
    assert.equal(update.entries[0].text, 'merged');
  } finally {
    setAutomationIndex(null);
    store.close();
    ledger.close();
  }
});

test('CRLF in the stored row still matches — normalisation is CRLF->LF then trim (read time)', () => {
  const ledger = ledgerDb();
  const store = twoTurnStore(`\r\n${UPDATE_TEXT.replace(/\n/g, '\r\n')}\r\n`);
  try {
    seedSubmission(ledger);
    setAutomationIndex(indexOver(ledger));
    const update = v4Page(store).turns.find((t) => t.turnId === 't-update');
    assert.deepEqual(update.prompt.automation, AUTOMATION);
  } finally {
    setAutomationIndex(null);
    store.close();
    ledger.close();
  }
});

test('a spliced owner draft is a miss — one character of difference (read time)', () => {
  const ledger = ledgerDb();
  // A spliced draft: text typed into the middle of the update.
  const spliced = 'summarize wha[program merge] 1 update — lane alpha\n\nNext: open program_board\n';
  const store = twoTurnStore(spliced);
  try {
    seedSubmission(ledger);
    setAutomationIndex(indexOver(ledger));
    const update = v4Page(store).turns.find((t) => t.turnId === 't-update');
    assert.equal(Object.hasOwn(update.prompt, 'automation'), false, 'a spliced draft is not an automated submission');
    // Non-vacuous: the very same wired index does annotate the exact text.
    assert.deepEqual(indexOver(ledger).match(LEDGER_SESSION, UPDATE_TEXT), AUTOMATION);
  } finally {
    setAutomationIndex(null);
    store.close();
    ledger.close();
  }
});

test('queue autosend and remote-api sends are the owner\'s text, not CTM\'s (read time)', () => {
  const ledger = ledgerDb();
  const store = storeWith([
    { stableKey: 'k-auto', turnId: 't-auto', kind: 'user_prompt', text: UPDATE_TEXT, provenance: 'human', positionKey: 'p1' },
    { stableKey: 'k-phone', turnId: 't-phone', kind: 'user_prompt', text: 'phone prompt\n', provenance: 'human', positionKey: 'p2' },
  ]);
  try {
    // A control row in the SAME session that IS automated, so the negatives are not vacuous.
    seedSubmission(ledger, { messageId: 'pe-7', source: 'program-events' });
    seedSubmission(ledger, { messageId: 'q-1', source: 'queue-autosend' });
    seedSubmission(ledger, { messageId: 'r-1', source: 'remote-api', text: 'phone prompt\n' });
    const index = indexOver(ledger);
    setAutomationIndex(index);
    const turns = v4Page(store).turns;
    assert.deepEqual(turns.find((t) => t.turnId === 't-auto').prompt.automation, AUTOMATION, 'the automated control row is a hit');
    assert.equal(Object.hasOwn(turns.find((t) => t.turnId === 't-phone').prompt, 'automation'), false);
    assert.ok(!AUTOMATED_SOURCES.includes('queue-autosend'));
    assert.ok(!AUTOMATED_SOURCES.includes('remote-api'));
    assert.equal(index.match('ctm-another-session', UPDATE_TEXT), null, 'the join is scoped to one session');
  } finally {
    setAutomationIndex(null);
    store.close();
    ledger.close();
  }
});

test('with CTM_CONVO_SESSION_UPDATES off nothing is annotated (read time)', () => {
  const ledger = ledgerDb();
  const store = twoTurnStore();
  const saved = process.env.CTM_CONVO_SESSION_UPDATES;
  try {
    seedSubmission(ledger);
    setAutomationIndex(indexOver(ledger));
    process.env.CTM_CONVO_SESSION_UPDATES = '1'; // default ON
    assert.deepEqual(v4Page(store).turns.find((t) => t.turnId === 't-update').prompt.automation, AUTOMATION);
    process.env.CTM_CONVO_SESSION_UPDATES = '0';
    const off = v4Page(store).turns.find((t) => t.turnId === 't-update');
    assert.equal(Object.hasOwn(off.prompt, 'automation'), false);
  } finally {
    if (saved === undefined) delete process.env.CTM_CONVO_SESSION_UPDATES;
    else process.env.CTM_CONVO_SESSION_UPDATES = saved;
    setAutomationIndex(null);
    store.close();
    ledger.close();
  }
});

test('a contract-2 page row carries the automation envelope at top level (read time)', () => {
  const ledger = ledgerDb();
  try {
    seedSubmission(ledger);
    setAutomationIndex(indexOver(ledger));
    const row = {
      kind: 'user_prompt', provenance: 'human', text: UPDATE_TEXT, created_at_ms: 10,
      turn_id: 't-update', stable_key: 'k-update', provider: 'codex', model: null, position_key: 'p1',
    };
    const message = _v2RowToMessage(row, null, LEDGER_SESSION);
    assert.equal(message.role, 'user');
    assert.equal(message.provenance, 'human', 'the stored provenance is not rewritten');
    assert.deepEqual(message.automation, AUTOMATION);
    assert.equal(Object.hasOwn(message.metadata, 'automation'), false, 'the annotation is not hidden in metadata');
    const plain = _v2RowToMessage({ ...row, stable_key: 'k-owner', turn_id: 't-owner', text: 'owner prompt' }, null, LEDGER_SESSION);
    assert.equal(Object.hasOwn(plain, 'automation'), false);
    // No session to join against (or no index wired) => no annotation, never an error.
    assert.equal(Object.hasOwn(_v2RowToMessage(row, null, null), 'automation'), false);
  } finally {
    setAutomationIndex(null);
    ledger.close();
  }
});

test('the canonical contract-2 page annotates CTM\'s own row and only that row (read time)', () => {
  const ledger = ledgerDb();
  const store = twoTurnStore();
  try {
    seedSubmission(ledger);
    setAutomationIndex(indexOver(ledger));
    // The real page path (getMessagesPage -> getMessagesPageWithSelection -> _v2MessagesPage),
    // not a hand-built row: this is what the session-messages route serves.
    const { messages } = getMessagesPage(store, { sessionId: LEDGER_SESSION, limit: 10 });
    const prompts = messages.filter((m) => m.kind === 'user_prompt');
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts[0].automation, AUTOMATION);
    assert.equal(prompts[0].provenance, 'human');
    assert.equal(Object.hasOwn(prompts[0].metadata, 'automation'), false);
    assert.equal(Object.hasOwn(prompts[1], 'automation'), false, 'the owner\'s own prompt is not annotated');
  } finally {
    setAutomationIndex(null);
    store.close();
    ledger.close();
  }
});

test('a page builder with no index wired annotates nothing (the unwired-default contract)', () => {
  const ledger = ledgerDb();
  const store = twoTurnStore();
  try {
    seedSubmission(ledger);
    setAutomationIndex(null);
    const turns = v4Page(store).turns;
    for (const turn of turns) assert.equal(Object.hasOwn(turn.prompt, 'automation'), false);
  } finally {
    store.close();
    ledger.close();
  }
});
