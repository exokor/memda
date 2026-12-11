'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  PROVENANCE,
  ENVELOPES,
  BUILTIN_LOCAL_COMMANDS,
  classifyUserProvenance,
  claudeQueuedPromptEntry,
  parseCommandEcho,
  userRowKind,
} = require('@memda/shared/conversation-provenance');
const {
  projectOwnerAnswerText,
  ownerTextIncludes,
  MAX_REPLY_SOURCE_CHARS,
} = require('@memda/shared/owner-answer-text');

// lib/usage-session-rollup.js (the legacy SQL rollup) is retired. promptDisplayText was a
// pure helper there; this test keeps its exact behaviour inline so the provenance coverage survives.
const PROMPT_TEXT_CHARS = 160;
function promptDisplayText(raw) {
  const text = String(raw || '');
  const echo = parseCommandEcho(text);
  const shown = echo && echo.name ? `/${echo.name} ${echo.args}` : text;
  return shown.replace(/\s+/g, ' ').trim().slice(0, PROMPT_TEXT_CHARS);
}

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'conversation-provenance');
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'expected.json'), 'utf8'));

const CLAUDE_FIXTURES = ['claude-fixture-a.jsonl', 'claude-fixture-b.jsonl', 'claude-fixture-c.jsonl'];
const CODEX_FIXTURES = ['codex-fixture-parent.jsonl', 'codex-fixture-child.jsonl'];

function readJsonlRows(fileName) {
  const full = path.join(FIXTURE_DIR, fileName);
  return fs.readFileSync(full, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function claudeText(row) {
  return row.message.content;
}

function codexText(row) {
  return row.payload.content[0].text;
}

function classifyFixtureFile(fileName) {
  const isCodex = CODEX_FIXTURES.includes(fileName);
  const provider = isCodex ? 'openai' : 'claude';
  const rows = readJsonlRows(fileName);
  const counts = {};
  let unknownTagCount = 0;
  for (const row of rows) {
    const text = isCodex ? codexText(row) : claudeText(row);
    const entry = isCodex ? undefined : row;
    const classified = classifyUserProvenance({ provider, entry, text });
    counts[classified.provenance] = (counts[classified.provenance] || 0) + 1;
    if (classified.unknownTag !== null) unknownTagCount += 1;
  }
  return { counts, unknownTagCount, rowCount: rows.length };
}

// --- fixture corpus vs expected.json -----------------------

test('fixture provenance counts match expected.json (all fixtures)', () => {
  const allFixtures = [...CLAUDE_FIXTURES, ...CODEX_FIXTURES];
  let totalUnknownTag = 0;
  for (const fileName of allFixtures) {
    const { counts, unknownTagCount } = classifyFixtureFile(fileName);
    assert.deepEqual(counts, EXPECTED[fileName], `provenance counts mismatch for ${fileName}`);
    totalUnknownTag += unknownTagCount;
  }
  assert.equal(totalUnknownTag, 0, 'no fixture row should have an unresolved unknownTag');
});

// --- Field-tier unit cases ----------------------------------------------

test('origin.kind human beats an isMeta relay text (tier 1 wins over tier 4/5)', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: { origin: { kind: 'human' }, isMeta: true },
    text: 'Another Claude session sent a message: hello',
  });
  assert.equal(result.provenance, 'human');
  assert.equal(result.tier, 1);
});

test('task-notification without isMeta classifies via origin.kind (tier 1)', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: { origin: { kind: 'task-notification' } },
    text: '<task-notification>Subagent finished</task-notification>',
  });
  assert.equal(result.provenance, 'task_notification');
  assert.equal(result.tier, 1);
});

test('origin.kind auto-continuation classifies as harness_context (tier 1)', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: { origin: { kind: 'auto-continuation' }, isMeta: true },
    text: 'Continue working on the remaining files.',
  });
  assert.equal(result.provenance, 'harness_context');
  assert.equal(result.tier, 1);
  assert.equal(result.reason, 'auto_continuation');
});

test('an unknown origin.kind still falls through to the text-envelope tiers', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: { origin: { kind: 'some-future-origin' } },
    text: '<agent-message from="peer-1">hello</agent-message>',
  });
  assert.equal(result.provenance, 'peer');
  assert.equal(result.tier, 5);
});

test('isCompactSummary row classifies as compaction (tier 2)', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: { isCompactSummary: true },
    text: 'This session is being continued from a previous conversation. Summary: ...',
  });
  assert.equal(result.provenance, 'compaction');
  assert.equal(result.tier, 2);
});

test('isSidechain row classifies as subagent (tier 3)', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: { isSidechain: true },
    text: 'Do the thing.',
  });
  assert.equal(result.provenance, 'subagent');
  assert.equal(result.tier, 3);
});

test('isMeta row with unmatched text falls to harness_context/is_meta_unmatched (tier 4)', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: { isMeta: true },
    text: 'some arbitrary meta text nobody recognizes',
  });
  assert.equal(result.provenance, 'harness_context');
  assert.equal(result.tier, 4);
  assert.equal(result.reason, 'is_meta_unmatched');
});

test('from extraction for <agent-message from="abc">', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: '<agent-message from="abc">hi there</agent-message>',
  });
  assert.equal(result.provenance, 'peer');
  assert.equal(result.from, 'abc');
});

test('from extraction for task-id', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: '<task-notification><task-id>task-42</task-id> done</task-notification>',
  });
  assert.equal(result.provenance, 'task_notification');
  assert.equal(result.from, 'task-42');
});

test('oversize text (70k chars) with a leading <task-notification> still classifies via the 4096-char slice', () => {
  const text = '<task-notification>' + 'x'.repeat(70000);
  const result = classifyUserProvenance({ provider: 'claude', entry: {}, text });
  assert.equal(result.provenance, 'task_notification');
  assert.equal(result.tier, 5);
});

test('unknownTag set for an unrecognized leading tag, still classified human', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: '<brand-new-envelope>something the classifier has never seen</brand-new-envelope>',
  });
  assert.equal(result.provenance, 'human');
  assert.equal(result.tier, 6);
  assert.equal(result.reason, 'unknown_envelope');
  assert.equal(result.unknownTag, 'brand-new-envelope');
});

test('provider openai resume-id echo classifies as harness_context', () => {
  const result = classifyUserProvenance({
    provider: 'openai',
    entry: {},
    text: 'aa00000a-0000-4000-8000-00000000000a',
  });
  assert.equal(result.provenance, 'harness_context');
  assert.equal(result.reason, 'resume_id_echo');
});

test('resume-id echo text is NOT harness_context for claude provider (providerOnly gate)', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: 'aa00000a-0000-4000-8000-00000000000a',
  });
  assert.equal(result.provenance, 'human');
  assert.equal(result.reason, 'default');
});

test('system-reminder-only text classifies as harness_context', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: '<system-reminder>some injected context</system-reminder>',
  });
  assert.equal(result.provenance, 'harness_context');
  assert.equal(result.reason, 'system_reminder_only');
});

// the
// <recommended_plugins> harness block had no ENVELOPES row, so it fell through to
// { provenance:'human', reason:'unknown_envelope' } and became a session title. Both the
// underscored spelling and the run-together one are seen in the wild.
test('<recommended_plugins> and <recommendedplugins> classify as harness_context, not human', () => {
  for (const text of [
    '<recommended_plugins>\nsome-plugin-hint\n</recommended_plugins>',
    '<recommendedplugins>\nsome-plugin-hint\n</recommendedplugins>',
  ]) {
    const result = classifyUserProvenance({ provider: 'claude', entry: {}, text });
    assert.equal(result.provenance, 'harness_context', text.slice(0, 24));
    assert.notEqual(result.provenance, 'human');
    assert.equal(result.reason, 'recommended_plugins');
    assert.equal(result.unknownTag, null, 'a matched envelope never reports an unknown tag');
  }
});

test('the pre-existing environment_context rung is unchanged and still wins over a plain prompt', () => {
  const env = classifyUserProvenance({ provider: 'claude', entry: {}, text: '<environment_context>cwd=/x</environment_context>' });
  assert.equal(env.provenance, 'harness_context');
  assert.equal(env.reason, 'environment_context');
  const plain = classifyUserProvenance({ provider: 'claude', entry: {}, text: 'please fix the bug in the login flow' });
  assert.equal(plain.provenance, 'human');
  assert.equal(plain.reason, 'default');
});

test('a plain human prompt without any fields classifies human/default at tier 6', () => {
  const result = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: 'please fix the bug in the login flow',
  });
  assert.equal(result.provenance, 'human');
  assert.equal(result.tier, 6);
  assert.equal(result.reason, 'default');
  assert.equal(result.unknownTag, null);
});

// --- mutation meta-tests ---------------------------------------------

test('mutating a fixture peer row (origin.kind=human, isMeta=false) now classifies human', () => {
  const rows = readJsonlRows('claude-fixture-a.jsonl');
  const peerRow = rows.find(row => (row.origin || {}).kind === 'peer');
  assert.ok(peerRow, 'fixture must contain at least one origin.kind=peer row to mutate');

  const before = classifyUserProvenance({ provider: 'claude', entry: peerRow, text: claudeText(peerRow) });
  assert.equal(before.provenance, 'peer');

  const mutated = JSON.parse(JSON.stringify(peerRow));
  mutated.origin.kind = 'human';
  mutated.isMeta = false;
  const after = classifyUserProvenance({ provider: 'claude', entry: mutated, text: claudeText(mutated) });
  assert.equal(after.provenance, 'human');
  assert.equal(after.tier, 1);
});

test('ENVELOPES minus peer_relay makes an isMeta relay row harness_context/is_meta_unmatched, and a non-isMeta relay text human/default', () => {
  const envelopesWithoutPeerRelay = ENVELOPES.filter(row => row.reason !== 'peer_relay');
  assert.ok(envelopesWithoutPeerRelay.length < ENVELOPES.length, 'the filtered table must actually drop a row');

  const metaRelay = classifyUserProvenance(
    { provider: 'claude', entry: { isMeta: true }, text: 'Another Claude session sent a message: hi' },
    { envelopes: envelopesWithoutPeerRelay }
  );
  assert.equal(metaRelay.provenance, 'harness_context');
  assert.equal(metaRelay.reason, 'is_meta_unmatched');

  const nonMetaRelay = classifyUserProvenance(
    { provider: 'claude', entry: {}, text: 'Another Claude session sent a message: hi' },
    { envelopes: envelopesWithoutPeerRelay }
  );
  assert.equal(nonMetaRelay.provenance, 'human');
  assert.equal(nonMetaRelay.reason, 'default');
});

// --- PROVENANCE sanity -----------------------------------------------------

test('PROVENANCE is frozen and lists exactly the 9 documented buckets', () => {
  assert.ok(Object.isFrozen(PROVENANCE));
  assert.deepEqual(PROVENANCE, [
    'human', 'peer', 'task_notification', 'local_command', 'skill_load',
    'compaction', 'interrupted', 'harness_context', 'subagent',
  ]);
});

// --- usage task grouping: command echoes are not prompts ---------------
// The four records reproduce the command-echo shapes Claude emits:
// Claude >= 2.1.28x stamps origin.kind='human' on some local-command rows, which used to win before the text envelopes.

const ECHO_RECORDS = {
  caveat: { type: 'user', uuid: 'aaaaaaaa-0001-4000-8000-000000000001', isMeta: true, origin: { kind: 'human' },
    text: '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>' },
  compact: { type: 'user', uuid: 'aaaaaaaa-0002-4000-8000-000000000002', origin: { kind: 'human' },
    text: '<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>' },
  stdout: { type: 'user', uuid: 'aaaaaaaa-0003-4000-8000-000000000003', origin: { kind: 'human' },
    text: '<local-command-stdout>Set model to `Fable 5.1` and saved as your default for new sessions</local-command-stdout>' },
  designDoc: { type: 'user', uuid: 'aaaaaaaa-0004-4000-8000-000000000004', origin: { kind: 'human' },
    text: '<command-message>design-doc</command-message>\n<command-name>/design-doc</command-name>\n<command-args>review the widget layout: [Image #1]. 1. the spacing looks off. 2. the header wraps oddly.</command-args>' },
};

function classifyRecord({ text, ...entry }) {
  return classifyUserProvenance({ provider: 'claude', entry, text });
}

test('origin.kind=human command rows -- caveat, /compact echo, stdout are local_command; the /design-doc echo is a human prompt', () => {
  const caveat = classifyRecord(ECHO_RECORDS.caveat);
  assert.deepEqual([caveat.provenance, caveat.reason], ['local_command', 'local_command_output']);
  const compact = classifyRecord(ECHO_RECORDS.compact);
  assert.deepEqual([compact.provenance, compact.reason], ['local_command', 'command_echo']);
  const stdout = classifyRecord(ECHO_RECORDS.stdout);
  assert.deepEqual([stdout.provenance, stdout.reason], ['local_command', 'local_command_output']);
  const design = classifyRecord(ECHO_RECORDS.designDoc);
  assert.deepEqual([design.provenance, design.reason], ['human', 'skill_invocation']);
});

test('command echo builtin-vs-skill split holds on every tier (origin human, isMeta, no origin), either tag order', () => {
  for (const entry of [{ origin: { kind: 'human' } }, { isMeta: true }, {}]) {
    const builtin = classifyUserProvenance({ provider: 'claude', entry, text: '<command-name>/clear</command-name><command-message>clear</command-message>' });
    assert.deepEqual([builtin.provenance, builtin.reason], ['local_command', 'command_echo'], JSON.stringify(entry));
    const skill = classifyUserProvenance({ provider: 'claude', entry, text: '<command-name>/design-doc</command-name><command-args>x</command-args>' });
    assert.deepEqual([skill.provenance, skill.reason], ['human', 'skill_invocation'], JSON.stringify(entry));
    const skillMessageFirst = classifyUserProvenance({ provider: 'claude', entry, text: '<command-message>design-doc</command-message><command-name>/design-doc</command-name>' });
    assert.deepEqual([skillMessageFirst.provenance, skillMessageFirst.reason], ['human', 'skill_invocation'], JSON.stringify(entry));
  }
  assert.ok(Object.isFrozen(BUILTIN_LOCAL_COMMANDS));
  assert.ok(['compact', 'clear', 'model', 'upgrade'].every((name) => BUILTIN_LOCAL_COMMANDS.includes(name)));
});

test('other origin.kind values keep tier 1 even when the text looks like a command echo', () => {
  const peer = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'peer' } }, text: '<command-name>/compact</command-name>' });
  assert.deepEqual([peer.provenance, peer.tier, peer.reason], ['peer', 1, 'origin_peer']);
  const plainHuman = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text: 'continue' });
  assert.deepEqual([plainHuman.provenance, plainHuman.reason], ['human', 'origin_human']);
});

test('promptDisplayText shows a skill echo as `/name args` and leaves ordinary prompts alone (160-char cap)', () => {
  assert.equal(promptDisplayText(ECHO_RECORDS.designDoc.text),
    '/design-doc review the widget layout: [Image #1]. 1. the spacing looks off. 2. the header wraps oddly.');
  assert.equal(promptDisplayText('<command-name>/clear</command-name>\n<command-args></command-args>'), '/clear');
  assert.equal(promptDisplayText('<command-name>/x</command-name><command-args>' + 'a'.repeat(300)), '/x ' + 'a'.repeat(157)); // unterminated: the query cut it at 400
  assert.equal(promptDisplayText('  fix   the\nbug '), 'fix the bug');
  assert.equal(promptDisplayText('plain text mentioning <command-name>/x</command-name> later'), 'plain text mentioning <command-name>/x</command-name> later');
  assert.equal(promptDisplayText('z'.repeat(300)).length, 160);
});

const QUEUED_LINE = {"parentUuid":"aaaaaaaa-0000-4000-8000-000000000001","isSidechain":false,"attachment":{"type":"queued_command","prompt":"What to approve?","source_uuid":"aa00000c-0000-4000-8000-00000000000c","delivery_id":"aa00000d-0000-4000-8000-00000000000d","commandMode":"prompt","origin":{"kind":"human"},"timestamp":"2026-10-08T00:48:24.706Z","humanTurn":true},"type":"attachment","uuid":"aa00000e-0000-4000-8000-00000000000e","timestamp":"2026-10-08T00:48:24.706Z","sessionId":"aa00000b-0000-4000-8000-00000000000b"};

test('claudeQueuedPromptEntry turns a queued_command prompt attachment into the user entry it stands for', () => {
  assert.deepEqual(claudeQueuedPromptEntry(QUEUED_LINE), {
    type: 'user',
    uuid: 'aa00000e-0000-4000-8000-00000000000e',
    parentUuid: 'aaaaaaaa-0000-4000-8000-000000000001',
    sessionId: 'aa00000b-0000-4000-8000-00000000000b',
    timestamp: '2026-10-08T00:48:24.706Z',
    isSidechain: false,
    origin: { kind: 'human' },
    promptId: 'aa00000c-0000-4000-8000-00000000000c',
    message: { role: 'user', content: 'What to approve?' },
  });
});

test('claudeQueuedPromptEntry refuses everything that is not a prompt-mode queued attachment', () => {
  const withAtt = (patch) => ({ ...QUEUED_LINE, attachment: { ...QUEUED_LINE.attachment, ...patch } });
  assert.equal(claudeQueuedPromptEntry(withAtt({ commandMode: 'task-notification' })), null);
  assert.equal(claudeQueuedPromptEntry({ type: 'queue-operation', operation: 'enqueue', content: 'What to approve?' }), null);
  assert.equal(claudeQueuedPromptEntry(withAtt({ prompt: '' })), null);
  assert.equal(claudeQueuedPromptEntry(withAtt({ prompt: '  \n ' })), null);
  assert.equal(claudeQueuedPromptEntry(withAtt({ prompt: [] })), null);
  assert.equal(claudeQueuedPromptEntry(withAtt({ type: 'other' })), null);
  assert.equal(claudeQueuedPromptEntry({ type: 'user', message: { role: 'user', content: 'hi' } }), null);
  assert.equal(claudeQueuedPromptEntry(null), null);
  assert.equal(claudeQueuedPromptEntry('x'), null);
});

test('claudeQueuedPromptEntry converts a content-block prompt and a missing origin', () => {
  const blocks = [{ type: 'text', text: 'hello' }];
  const out = claudeQueuedPromptEntry({ ...QUEUED_LINE, attachment: { ...QUEUED_LINE.attachment, prompt: blocks, origin: undefined } });
  assert.deepEqual(out.message.content, blocks);
  assert.equal(out.origin, undefined);
});

// ---------------------------------------
// The PURE owner-answer projection: only the SELECTED ANSWER is the owner's words. These cases call
// the real helper — no source-text assertions — so a rewritten implementation still has to satisfy
// them. mapper+attestation halves live in owner-merge-authority.test.js.

const REPLY_TAG = 'send_user_message_question_reply';
function wrapper(inner) {
  return `<${REPLY_TAG}>${inner}</${REPLY_TAG}>`;
}
function reply(items) {
  return wrapper(JSON.stringify(items));
}

test('a plain message is exactly one section, byte-identical to the raw row', () => {
  for (const raw of [
    'please fix the bug in the login flow',
    '修复登录流程\n  keep the   bytes  \n',
    'plain text mentioning command-name later',
    '',
  ]) {
    const projected = projectOwnerAnswerText(raw);
    assert.deepEqual(projected, { structured: false, sections: [raw] }, JSON.stringify(raw));
    assert.equal(projected.sections[0], raw, 'the original bytes survive untouched');
  }
});

test('a complete wrapper projects the selected answer only — never the question, options or ids', () => {
  const raw = reply([{
    answer: 'merge fix/login now',
    question: 'should I merge fix/login now?',
    questionItemId: 'q-1',
    options: ['merge fix/login now', 'ignore it'],
  }]);
  assert.deepEqual(projectOwnerAnswerText(raw), { structured: true, sections: ['merge fix/login now'] });
  assert.equal(ownerTextIncludes(raw, 'merge fix/login now'), true);
  assert.equal(ownerTextIncludes(raw, 'should I merge fix/login now?'), false, 'the agent\'s question is not the owner');
  assert.equal(ownerTextIncludes(raw, 'questionItemId'), false, 'field names are not owner words');
  assert.equal(ownerTextIncludes(raw, 'ignore it'), false, 'an unselected alternative is not the owner');
});

test('JSON escapes and Unicode are decoded by the native parser, not re-encoded', () => {
  const decoded = 'say "hi"\nand \\ backslash — café 修复';
  const raw = reply([{ answer: decoded, question: 'q?' }]);
  assert.ok(raw.includes('\\"hi\\"'), 'the raw row really carries JSON escapes');
  const projected = projectOwnerAnswerText(raw);
  assert.deepEqual(projected.sections, [decoded]);
  assert.equal(ownerTextIncludes(raw, 'café 修复'), true);
});

test('multiple answers are independent sections — a cross-answer quote is never the owner\'s words', () => {
  // The sections happen to abut in a joined haystack ("answer one answer two" contains "one answer"),
  // so a concatenating implementation cannot pass this case.
  const raw = reply([{ answer: 'answer one ', questionItemId: 'q-1' }, { answer: 'answer two', questionItemId: 'q-2' }]);
  assert.deepEqual(projectOwnerAnswerText(raw).sections, ['answer one ', 'answer two']);
  assert.equal(ownerTextIncludes(raw, 'answer one'), true);
  assert.equal(ownerTextIncludes(raw, 'answer two'), true);
  assert.equal(ownerTextIncludes(raw, 'one answer'), false, 'sections are never concatenated');
  assert.ok(projectOwnerAnswerText(raw).sections.join('').includes('one answer'),
    'the fabricated quote really is present once the sections are concatenated');
});

test('every malformed, partial, mixed or oversize wrapper fails closed to ZERO sections', () => {
  const bad = {
    invalid_json: wrapper('not json at all'),
    wrong_top_level_type: wrapper('{"answer":"merge it"}'),
    empty_array: wrapper('[]'),
    nested_array_item: wrapper('[[{"answer":"merge it"}]]'),
    string_item: wrapper('["merge it"]'),
    missing_answer_key: wrapper('[{"question":"merge it?"}]'),
    non_string_answer: wrapper('[{"answer":42}]'),
    null_item: wrapper('[null]'),
    blank_answer: wrapper('[{"answer":"   "}]'),
    mixed_valid_and_blank: wrapper('[{"answer":"merge it"},{"answer":""}]'),
    mixed_valid_and_non_object: wrapper('[{"answer":"merge it"},"x"]'),
    attribute_on_open_tag: `<${REPLY_TAG} id="1">[{"answer":"merge it"}]</${REPLY_TAG}>`,
    uppercase_tag: `<${REPLY_TAG.toUpperCase()}>[{"answer":"merge it"}]</${REPLY_TAG.toUpperCase()}>`,
    missing_closing_tag: `<${REPLY_TAG}>[{"answer":"merge it"}]`,
    closing_only: `</${REPLY_TAG}>`,
    partial_ending: `<${REPLY_TAG}>[{"answer":"merge it"}]</${REPLY_TAG}`,
    trailing_prose: `${reply([{ answer: 'merge it' }])}\nand also do the other thing`,
    leading_prose: `note to self: ${reply([{ answer: 'merge it' }])}`,
    prose_mentioning_the_tag: `the <${REPLY_TAG}> wrapper is what the card sends`,
  };
  for (const [name, raw] of Object.entries(bad)) {
    assert.deepEqual(projectOwnerAnswerText(raw), { structured: true, sections: [] }, name);
    assert.equal(ownerTextIncludes(raw, 'merge it'), false, `${name} carries no owner words`);
  }
});

test('duplicate answers stay two sections of their own (no dedupe, no join)', () => {
  const raw = reply([{ answer: 'merge it', questionItemId: 'q-1' }, { answer: 'merge it', questionItemId: 'q-2' }]);
  assert.deepEqual(projectOwnerAnswerText(raw).sections, ['merge it', 'merge it']);
  assert.equal(ownerTextIncludes(raw, 'merge it'), true);
  // The question is still not owner words, even when it repeats an answer verbatim elsewhere.
  const withQuestion = reply([{ answer: 'merge it', question: 'merge it', questionItemId: 'q-1' }]);
  assert.deepEqual(projectOwnerAnswerText(withQuestion).sections, ['merge it']);
  // Duplicate MEMBERS are the native decoder's business, not a grammar of ours: last one wins.
  assert.deepEqual(projectOwnerAnswerText(wrapper('[{"answer":"first","answer":"second"}]')).sections, ['second']);
});

test('the 8000-character recognized-wrapper bound is inclusive, and an oversize wrapper is wordless', () => {
  assert.equal(MAX_REPLY_SOURCE_CHARS, 8000);
  const innerLength = (answerLength) => wrapper(`[{"answer":"${'x'.repeat(answerLength)}"}]`).length;
  const atBound = wrapper(`[{"answer":"${'x'.repeat(8000 - innerLength(0))}"}]`);
  assert.equal(atBound.length, 8000, 'the fixture sits exactly on the bound');
  assert.deepEqual(projectOwnerAnswerText(atBound), { structured: true, sections: ['x'.repeat(8000 - innerLength(0))] });

  const overBound = wrapper(`[{"answer":"${'x'.repeat(8000 - innerLength(0) + 1)}"}]`);
  assert.equal(overBound.length, 8001);
  assert.deepEqual(projectOwnerAnswerText(overBound), { structured: true, sections: [] });
});

test('ownerTextIncludes refuses an empty/non-string quote and a non-string source', () => {
  const raw = reply([{ answer: 'merge it', question: 'merge fix/login?' }]);
  for (const quote of ['', undefined, null, 0, 42, {}, ['merge it']]) {
    assert.equal(ownerTextIncludes(raw, quote), false, `quote ${JSON.stringify(quote)} carries no words`);
  }
  for (const source of [undefined, null, 42, {}, ['merge it']]) {
    assert.deepEqual(projectOwnerAnswerText(source), { structured: false, sections: [] }, `source ${JSON.stringify(source)}`);
    assert.equal(ownerTextIncludes(source, 'merge it'), false);
  }
});

// — Claude Code stores a multi-line CTM delivery as ONE paste block
// (see the note above).
// Ids and texts below are invented; no real session id or ledger id appears.

/** `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n` — Claude Code's wrapper. */
const pasted = (body) => `\n\n<pasted_content id="0b1c">\n${body}\n</pasted_content id="0b1c">\n`;

test('a wrapped CTM delivery on an origin.kind=human record is peer/ctm_program_delivery (the human short-circuit is not reached)', () => {
  const hit = classifyUserProvenance({
    provider: 'claude',
    entry: { origin: { kind: 'human' } }, // CTM types these into the terminal, so the provider stamps human
    text: pasted('[program merge] 1 update - watchdog: local main is 2 commit(s) ahead'),
  });
  assert.equal(hit.provenance, 'peer');
  assert.equal(hit.reason, 'ctm_program_delivery');
  assert.equal(hit.tier, 1);
  assert.equal(userRowKind(hit.provenance), 'context_note', 'a new wrapped delivery stores as context_note/peer');

  const ask = classifyUserProvenance({
    provider: 'claude',
    entry: { origin: { kind: 'human' } },
    text: pasted('[session asks] 2 messages\n\n── 1/2 · ask from "abcdef01" ──'),
  });
  assert.equal(ask.provenance, 'peer');
  assert.equal(ask.reason, 'ctm_session_ask');
});

test('a wrapped peer relay / agent message classifies through the ENVELOPES peer rows', () => {
  const relay = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: pasted('Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/x.sock" from-name="worker-a">hi</cross-session-message>'),
  });
  assert.equal(relay.provenance, 'peer');
  assert.equal(relay.reason, 'peer_relay');

  const agent = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: pasted('<agent-message from="cafebabe">done</agent-message>'),
  });
  assert.equal(agent.provenance, 'peer');
  assert.equal(agent.reason, 'agent_message');
});

// follow-up (Gap 1): `from` must come off the SAME text the envelope test read, i.e.
// the sole paste body — not the raw row. Reading the raw text happened to work for `<agent-message>`
// because that regex is unanchored, but it is the classifier's text that decides, so both now agree.
// Ids and texts below are invented.
test('Gap 1: a wrapped peer message keeps its sender, and a wrapped task notification reports its real class', () => {
  const peer = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: pasted('<agent-message from="peer-x">hi</agent-message>'),
  });
  assert.equal(peer.provenance, 'peer');
  assert.equal(peer.reason, 'agent_message');
  assert.equal(peer.from, 'peer-x', 'a wrapped <agent-message> still yields its from');

  // The wrapped peer relay envelope: same rule, the sender is the body's native envelope.
  const relayed = classifyUserProvenance({
    provider: 'claude',
    entry: { isMeta: true },
    text: pasted('Another Claude session sent a message:\n<agent-message from="peer-relay-x">hi</agent-message>'),
  });
  assert.equal(relayed.provenance, 'peer');
  assert.equal(relayed.reason, 'peer_relay');
  assert.equal(relayed.from, 'peer-relay-x');

  // A wrapped task notification does NOT classify as task_notification: only the PEER rows of
  // ENVELOPES unwrap the sole body, so the row reads as the owner's text with an unknown envelope tag.
  // Reported here so the fact is pinned rather than assumed.
  const wrappedTask = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: pasted('<task-notification>\n<task-id>task-99</task-id>\n<summary>done</summary>\n</task-notification>'),
  });
  assert.equal(wrappedTask.provenance, 'human');
  assert.equal(wrappedTask.reason, 'unknown_envelope');
  assert.equal(wrappedTask.unknownTag, 'pasted_content');
  assert.equal(wrappedTask.from, null, 'no task_notification class means no task-id sender');

  // Unwrapped, the same text IS a task notification and carries its task-id.
  const plainTask = classifyUserProvenance({
    provider: 'claude',
    entry: {},
    text: '<task-notification>\n<task-id>task-99</task-id>\n<summary>done</summary>\n</task-notification>',
  });
  assert.equal(plainTask.provenance, 'task_notification');
  assert.equal(plainTask.from, 'task-99');
});

test('an unwrapped delivery and its wrapped copy classify identically; a wrapped owner paste stays human', () => {
  const bodies = [
    '[program merge] 1 update - x',
    '[session asks] 1 message',
    '<session-reply id="ask-1" from="Lead" state="answered">\ndone\n</session-reply>',
  ];
  for (const body of bodies) {
    const plain = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text: body });
    const wrapped = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text: pasted(body) });
    assert.deepEqual(
      { provenance: wrapped.provenance, reason: wrapped.reason, tier: wrapped.tier },
      { provenance: plain.provenance, reason: plain.reason, tier: plain.tier },
      body.slice(0, 40),
    );
  }

  // A word outside the block means the owner composed something: still the owner's.
  for (const text of [
    pasted('fix the bug'),
    'hi ' + pasted('[program merge] 1 update - x'),
    pasted('[program merge] 1 update - x') + '\nthanks',
  ]) {
    const hit = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text });
    assert.equal(hit.provenance, 'human', JSON.stringify(text.slice(0, 40)));
    assert.equal(hit.reason, 'origin_human');
  }
});

test('the scan bound still declines oversize text (no whole-string unwrap on a giant row)', () => {
  const giant = `\n\n${pasted('[program merge] 1 update - x')}` + 'x'.repeat(70 * 1024);
  const hit = classifyUserProvenance({ provider: 'claude', entry: { origin: { kind: 'human' } }, text: giant });
  assert.equal(hit.provenance, 'human', 'above SCAN_BOUND_CHARS the wrapped text is not unwrapped');
});

// the display-title fix.
// The harness envelopes also persist as a bare `role="user"` row with NO stored provenance, so the
// client predicate (public/js/core/message-origin.js) must recognise them from their text. Every
// display-title path asks that predicate, so a session whose first user message is the envelope takes
// its title from the NEXT human message.

test('a harness-envelope first user message is not the owner, both spellings, and the display title moves to the next human message', () => {
  const { messageOrigin } = require('../public/js/core/message-origin');
  // the local `pickDisplayTitle` copy is deleted; the display title comes from
  // the recent-row producer, whose `titleView` the ONE resolver builds (the owner predicate
  // still blanks an envelope `first_message` before the resolver sees it).
  const { mapRecentSessionRow } = require('../lib/recent-catalog-query');
  const OWNER = 'actually fix the login bug';

  for (const envelope of [
    '<recommended_plugins>\n- claude-api\n</recommended_plugins>',
    '<recommendedplugins>{"plugins":[]}</recommendedplugins>',
  ]) {
    // The classifier sees the text as harness context…
    const hit = classifyUserProvenance({ provider: 'claude', text: envelope });
    assert.equal(hit.provenance, 'harness_context', envelope.slice(0, 30));
    assert.equal(hit.reason, 'recommended_plugins');
    // …and the bare role:"user" row (no kind, no provenance) reads `system`, never the owner.
    assert.equal(messageOrigin({ role: 'user', text: envelope }).origin, 'system');
    // A real owner prompt that merely MENTIONS the tag mid-text stays the owner (anchored).
    assert.equal(messageOrigin({ role: 'user', text: `why is ${envelope} here?` }).origin, 'owner');
    // The display title skips the envelope and names the next human text.
    assert.equal(mapRecentSessionRow({
      id: 'env-title-1', rename_name: '', title: '', first_message: envelope, last_user_content: OWNER, first_assistant_text: '',
    }).displayTitle, OWNER);
  }
});

test('the IMPORT side — parseSessionDisplayMetadata imports the first HUMAN prompt, skipping a leading envelope', async (t) => {
  const os = require('node:os');
  const { parseSessionDisplayMetadata } = require('../lib/session-display-metadata');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'display-metadata'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'sess-abc123.jsonl');
  const userLine = (text) => JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    cwd: '/proj',
    timestamp: '2026-11-19T00:00:00.000Z',
  });
  fs.writeFileSync(filePath, [
    userLine('<recommended_plugins>\n- claude-api\n</recommended_plugins>'),
    userLine('actually fix the login bug'),
  ].join('\n') + '\n');

  const parsed = await parseSessionDisplayMetadata(filePath, '/proj', 'proj-entry', {});
  assert.equal(parsed.firstMessage, 'actually fix the login bug',
    'the envelope is skipped; the next human prompt is the imported first message');
  assert.equal(parsed.userMsgCount, 2, 'the count still sees both user rows (unchanged)');

  // A plain human first prompt is still imported (nothing dropped).
  fs.writeFileSync(filePath, userLine('the owner spoke first') + '\n');
  const humanFirst = await parseSessionDisplayMetadata(filePath, '/proj', 'proj-entry', {});
  assert.equal(humanFirst.firstMessage, 'the owner spoke first');
});

// ── the peer-delivery marker helper
// the CTM turn gate imports, so it never re-derives the two marker literals itself. ────────────────

test('hasPeerDeliveryMarker finds a CTM peer delivery anywhere in a Stop-hook notification', () => {
  const {
    hasPeerDeliveryMarker, PEER_DELIVERY_MARKER_REASONS,
  } = require('@memda/shared/conversation-provenance');
  assert.deepEqual([...PEER_DELIVERY_MARKER_REASONS], ['ctm_program_delivery', 'ctm_session_ask']);

  const notification = (extra) => `<task-notification>\n<task-id>t1</task-id>\n<summary>Stop hook</summary>\n${extra}</task-notification>`;
  assert.equal(hasPeerDeliveryMarker(notification('[program example-review] 1 update - message: land it\n')), true);
  assert.equal(hasPeerDeliveryMarker(notification('[session asks] 1 message\n')), true);
  assert.equal(hasPeerDeliveryMarker(notification('<session-ask id="abc">hi</session-ask>\n')), true);
  // A plain notification (no CTM delivery on any line) is NOT peer work.
  assert.equal(hasPeerDeliveryMarker(notification('')), false);
  assert.equal(hasPeerDeliveryMarker('Worker abc report_ready -- read the report.'), false);
  // The marker is line-anchored (the SAME pattern the classifier uses): a mid-sentence mention stays
  // the owner's own text.
  assert.equal(hasPeerDeliveryMarker('please read [program x] 1 update and tell me'), false);
  // Non-string input never throws.
  assert.equal(hasPeerDeliveryMarker(undefined), false);
  assert.equal(hasPeerDeliveryMarker(null), false);
});

// ── the CODEX
// contextual fragment CTM now wraps a Codex notice in must classify EXACTLY as its unwrapped form —
// same provenance, same reason, same row kind, out of the human prompt index. Without this the wrap
// is a regression: the row would read `human/unknown_envelope` (the owner's own prompt) and a
// `user_prompt` row would enter the v2 human prompt index. Close to the producer: the fragment bytes
// come from the real wrapCodexContextFragment, so producer and classifier can never drift. ──────────
const wrapFragment = require('@memda/shared/conversation-provenance').wrapCodexContextFragment;

/** The stored-row shape the v2 prompt index gates on: kind from userRowKind(provenance), then text. */
function rowShape(text) {
  const hit = classifyUserProvenance({ provider: 'openai', entry: {}, text });
  return { hit, kind: userRowKind(hit.provenance) };
}

test('a wrapped CTM program notice classifies exactly as its unwrapped form (peer/ctm_program_delivery)', () => {
  const { matchCtmDeliveryEnvelope, userRowKind: kindOf } = require('@memda/shared/conversation-provenance');
  const { isOwnerPrompt } = require('../public/js/core/message-origin');
  const base = '[program example-review] 2 updates - watchdog: local main is 2 commit(s) ahead\n- lane 3 needs a ruling';
  const wrapped = wrapFragment(base);

  const plain = rowShape(base);
  const wrap = rowShape(wrapped);
  assert.deepEqual(
    { provenance: wrap.hit.provenance, reason: wrap.hit.reason, tier: wrap.hit.tier },
    { provenance: plain.hit.provenance, reason: plain.hit.reason, tier: plain.hit.tier },
    'wrapped and unwrapped are the SAME classification',
  );
  assert.equal(wrap.hit.provenance, 'peer');
  assert.equal(wrap.hit.reason, 'ctm_program_delivery');
  assert.equal(wrap.hit.unknownTag, null, 'the wrapper is unwrapped, not reported as an unknown envelope');
  assert.equal(matchCtmDeliveryEnvelope(wrapped).reason, 'ctm_program_delivery');
  // The provider is irrelevant to this path: CTM types the notice into the terminal, so it is read
  // the same for a codex ('openai') and a claude row.
  assert.equal(classifyUserProvenance({ provider: 'claude', entry: {}, text: wrapped }).reason, 'ctm_program_delivery');

  // Not an owner row and NOT a prompt-index row: user_prompt/human is what the v2 index selects.
  assert.equal(wrap.kind, 'context_note');
  assert.equal(kindOf(plain.hit.provenance), 'context_note', 'parity: base is a context_note too');
  assert.equal(isOwnerPrompt({ kind: wrap.kind, provenance: wrap.hit.provenance, text: wrapped }), false);
  assert.equal(wrap.kind === 'user_prompt' || wrap.hit.provenance === 'human', false, 'not selected by the index gate');
});

test('wrapped session-ask (header and bare block) and a wrapped [CTM] notice match their unwrapped forms', () => {
  const bodies = [
    '[session asks] 2 messages\n\n── 1/2 · ask from "abcdef01" ──',
    '<session-ask id="ask-1" from="Lead" state="open">please rule on the merge</session-ask>',
    '<session-reply id="ask-1" from="Lead" state="answered">\ndone\n</session-reply>',
    '[CTM] Delegated worker "abc" stopped: build failed',
  ];
  for (const body of bodies) {
    const plain = rowShape(body);
    const wrap = rowShape(wrapFragment(body));
    assert.deepEqual(
      { provenance: wrap.hit.provenance, reason: wrap.hit.reason, tier: wrap.hit.tier },
      { provenance: plain.hit.provenance, reason: plain.hit.reason, tier: plain.hit.tier },
      body.slice(0, 40),
    );
    assert.equal(wrap.hit.provenance, 'peer', body.slice(0, 40));
    assert.equal(wrap.kind, 'context_note');
  }
  // The [CTM] row reads `ctm_notice`, not a program/ask/peer row.
  assert.equal(rowShape(wrapFragment('[CTM] Delegated worker "abc" stopped: build failed')).hit.reason, 'ctm_notice');
});

test('only the source `ctm_program` unwraps — every other fragment (and a non-CTM body) is unchanged', () => {
  const notice = '[program example-review] 2 updates - watchdog: local main is 2 commit(s) ahead';
  // A DIFFERENT source is not CTM's own text and stays exactly as today: human/unknown_envelope.
  const userGoal = `<codex_internal_context source="user_goal">\n${notice}\n</codex_internal_context>`;
  const hit = rowShape(userGoal).hit;
  assert.equal(hit.provenance, 'human');
  assert.equal(hit.reason, 'unknown_envelope');
  assert.equal(hit.unknownTag, 'codex_internal_context');
  // The SAME source with a body that is not a CTM delivery is unchanged too (the unwrap is not a
  // blanket "any codex fragment is a peer delivery").
  const notDelivery = rowShape(wrapFragment('fix the login bug')).hit;
  assert.equal(notDelivery.provenance, 'human');
  assert.equal(notDelivery.reason, 'unknown_envelope');
  // ...and an owner who appended their own words to the notice is NOT unwrapped: the fragment is no
  // longer the whole row, so the owner's text stands.
  assert.equal(rowShape(wrapFragment(notice) + '\nthanks').hit.provenance, 'human');
  assert.equal(rowShape('hi ' + wrapFragment(notice)).hit.provenance, 'human');
});

test('the fragment unwrap fails closed on malformed input and never throws', () => {
  const { matchCtmDeliveryEnvelope, hasPeerDeliveryMarker } = require('@memda/shared/conversation-provenance');
  const notice = '[program example-review] 2 updates - watchdog: x';
  const wrapped = wrapFragment(notice);
  const openOnly = wrapped.slice(0, wrapped.length - '</codex_internal_context>'.length);
  const closeOnly = wrapped.slice('<codex_internal_context source="ctm_program">\n'.length);
  const emptyBody = '<codex_internal_context source="ctm_program">\n\n</codex_internal_context>';
  const spacesBody = '<codex_internal_context source="ctm_program">\n   \n</codex_internal_context>';
  for (const text of [openOnly, 'x' + wrapped, wrapped + 'x', emptyBody, spacesBody]) {
    assert.equal(matchCtmDeliveryEnvelope(text), null, JSON.stringify(text.slice(0, 44)));
  }
  // The line-anchored marker helper is a DIFFERENT rule (it asks "does the marker begin a line"), so
  // it still finds the notice line wherever the fragment is not the whole row; only a body with no
  // notice line is false. Nothing outside the wrapper is eaten either way.
  for (const text of [openOnly, 'x' + wrapped, wrapped + 'x', wrapped, notice]) {
    assert.equal(hasPeerDeliveryMarker(text), true, JSON.stringify(text.slice(0, 44)));
  }
  for (const text of [emptyBody, spacesBody]) {
    assert.equal(hasPeerDeliveryMarker(text), false, JSON.stringify(text.slice(0, 44)));
  }
  // A row with NO open marker is not a fragment: the notice line that is still whole is recognised
  // exactly as it is today (wrapped or not).
  assert.equal(matchCtmDeliveryEnvelope(closeOnly).reason, 'ctm_program_delivery');
  assert.equal(hasPeerDeliveryMarker(closeOnly), true);
  for (const bad of [undefined, null, 42, {}, ['[program x] 1 update']]) {
    assert.equal(matchCtmDeliveryEnvelope(bad), null, String(bad));
    assert.equal(hasPeerDeliveryMarker(bad), false, String(bad));
  }
});
