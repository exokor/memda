'use strict';

// The think loop extracts knowledge from
// conversation projection rows. Real temp brain, stub extractFn, no provider, no ports.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain.js');
const think = require('../loops/think');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { buildExtractionPrompt } = require('../extraction/knowledge-extractor');
const { commitConversationProjectionV2 } = require('../memory/conversation-projection-v2');
const { readSubscriberState, STATE_KEY } = require('../memory/conversation-subscriber');
const { applyConversationFeedPage } = require('../loops/brain-custom-writes');
// These cases exercise derived producers, which run only on the derivation
// home; a hermetic process has no CTM, so placement is injected rather than resolved.
const HOME_PLACEMENT = Object.freeze({ home: true, role: 'none', reason: 'not_box' });
// This file's own repository-relative path, derived from the tree (`packages/agent/tests-integration/…` here,
// `packages/agent/tests-integration/…` in the OSS export) — the receipt names its harness with it.
const HARNESS_REL = path.relative(require('@memda/shared/repo-root').resolveRepoRoot(__dirname), __filename).split(path.sep).join('/');

const EXTRACT_FROM_MS = 10_000;
let tmpDir;
let positionCounter = 0;

function seedRow(stableKey, createdAtMs, overrides = {}) {
  positionCounter += 1;
  commitConversationProjectionV2(brain.getDb(), [{
    stableKey, sessionId: 'session-think', turnId: `turn-${positionCounter}`,
    kind: 'user_prompt', text: `user says ${stableKey}`, provenance: 'human',
    provider: 'openai', model: 'gpt-5.5', createdAtMs,
    positionKey: String(positionCounter).padStart(8, '0'),
    ...overrides,
  }]);
}

function setExtractFromMs(value) {
  brain.setKv(STATE_KEY, JSON.stringify({ ...readSubscriberState(brain), extract_from_ms: value }));
}

function extractionRow(stableKey) {
  return brain.getDb().prepare('SELECT status,attempts FROM conversation_projection_extraction_v2 WHERE stable_key=?').get(stableKey);
}

function recordingExtract(seen, { fail = false } = {}) {
  return async (memories) => {
    seen.push(memories.map((m) => m.id));
    if (fail) throw new Error('extract down');
    return memories.map((m) => ({
      category: 'technical', subject: 'TestOwner', predicate: 'discussed', object: `about ${m.id}`,
      confidence: 0.8, source_memory_ids: [m.id],
    }));
  };
}

describe('think over conversation projection rows', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-think-projection-'));
    brain.closeDb();
    // One migration ladder per file. Later describes clone this same schema into their own
    // temp directory instead of calling initDb a second time.
    cloneDb(tmpDir, { brainModule: brain, name: 'test.db' });
    brain.setOwner('name', 'TestOwner');
    setExtractFromMs(EXTRACT_FROM_MS);
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts a row newer than extract_from_ms, cites conversation-v2:<key>, marks it done, never reselects it', async () => {
    seedRow('key-done', EXTRACT_FROM_MS + 5);
    const seen = [];
    const first = await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen) });
    assert.deepEqual(seen[0], ['conversation-v2:key-done']);
    assert.equal(first.memoriesProcessed, 1);
    assert.equal(first.knowledgeExtracted, 1);

    const knowledge = brain.findKnowledge({ subject: 'TestOwner' }).find((k) => k.object === 'about conversation-v2:key-done');
    assert.ok(knowledge, 'knowledge row inserted');
    assert.deepEqual(JSON.parse(knowledge.source_memory_ids), ['conversation-v2:key-done']);
    assert.equal(extractionRow('key-done').status, 'done');

    const callsBefore = seen.length;
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen) });
    assert.equal(seen.length, callsBefore, 'a done row yields an empty batch, so extractFn is not called again');
  });

  it('a throwing extraction writes failed with attempts=1, retries, and stops after the third failure', async () => {
    seedRow('key-fail', EXTRACT_FROM_MS + 20);
    const seen = [];
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen, { fail: true }) });
    assert.deepEqual(extractionRow('key-fail'), { status: 'failed', attempts: 1 });
    assert.equal(brain.listMemories({ extractionStatus: 'failed' }).length, 0, 'no memories row is touched');

    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen, { fail: true }) });
    assert.deepEqual(seen[1], ['conversation-v2:key-fail'], 'selected again');
    assert.equal(extractionRow('key-fail').attempts, 2);
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen, { fail: true }) });
    assert.equal(extractionRow('key-fail').attempts, 3);

    const callsBefore = seen.length;
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen, { fail: true }) });
    assert.equal(seen.length, callsBefore, 'not selected after the third failure');
    assert.equal(extractionRow('key-fail').attempts, 3);
  });

  it('a row older than extract_from_ms is never selected', async () => {
    seedRow('key-old', EXTRACT_FROM_MS - 1);
    const seen = [];
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen) });
    assert.equal(seen.flat().includes('conversation-v2:key-old'), false);
    assert.equal(extractionRow('key-old'), undefined);
  });

  it('selects no projection rows until the subscriber has bootstrapped (extract_from_ms 0)', async () => {
    seedRow('key-unbootstrapped', EXTRACT_FROM_MS + 50);
    setExtractFromMs(0);
    const seen = [];
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen) });
    assert.equal(seen.length, 0);
    assert.equal(extractionRow('key-unbootstrapped'), undefined);
    setExtractFromMs(EXTRACT_FROM_MS);
  });

  it('fills the batch with pending memories first, then tops up with projection rows', async () => {
    seedRow('key-mixed', EXTRACT_FROM_MS + 60);
    const memory = brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation', content: 'a plain pending memory', timestamp: '2026-03-22T10:00:00Z',
    });
    const seen = [];
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen) });
    assert.equal(seen[0][0], memory.id, 'pending memories come first');
    assert.ok(seen[0].includes('conversation-v2:key-mixed'));
    assert.equal(brain.listMemories({ extractionStatus: 'done' }).some((m) => m.id === memory.id), true);
    assert.equal(extractionRow('key-mixed').status, 'done');
  });

  it('an assistant_final row is never selected and gets no extraction row; a user_prompt row still is selected', async () => {
    seedRow('key-assistant', EXTRACT_FROM_MS + 70, { kind: 'assistant_final', text: 'assistant answer', provenance: '' });
    seedRow('key-user', EXTRACT_FROM_MS + 71);
    const seen = [];
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: recordingExtract(seen) });
    assert.equal(seen.flat().includes('conversation-v2:key-assistant'), false);
    assert.equal(seen.flat().includes('conversation-v2:key-user'), true);
    assert.equal(extractionRow('key-assistant'), undefined);
  });

  it('one tick extracts exactly the allowlisted rows, marks the rest skipped, and a second tick selects none of them', async () => {
    const ids = {};
    const ins = (key, m) => { ids[key] = brain.insertMemory({ timestamp: '2026-03-22T10:00:00Z', ...m }).id; };
    for (let i = 0; i < 3; i++) ins(`slack${i}`, { source: 'slack', memory_type: 'message', direction: 'inbound', participants: JSON.stringify(['Colleague A']), content: `I prefer tabs ${i}` });
    for (let i = 0; i < 2; i++) ins(`coding${i}`, { source: 'memda-coding', memory_type: 'coding_journal', content: `journal ${i}` });
    for (let i = 0; i < 2; i++) ins(`skill${i}`, { source: 'skill:weekly-reflection', memory_type: 'observed', content: `reflection ${i}` });
    ins('cal', { source: 'calendar', memory_type: 'calendar_event', content: 'Team planning workshop on Friday' });
    for (let i = 0; i < 3; i++) ins(`imsg${i}`, { source: 'imessage', memory_type: 'message', direction: 'outbound', content: `I prefer dark mode ${i}` });
    const seen = [];
    let prompt = '';
    const extractFn = async (memories, owner) => {
      seen.push(memories.map((m) => m.id));
      prompt = buildExtractionPrompt(memories, owner);
      return [];
    };
    const result = await think.runOnce({ placement: HOME_PLACEMENT, extractFn, batchSize: 20 });
    assert.deepEqual([...seen[0]].sort(), [ids.slack0, ids.slack1, ids.slack2, ids.imsg0, ids.imsg1, ids.imsg2, ids.cal].sort());
    assert.equal(result.memoriesProcessed, 7);
    for (const key of ['coding0', 'coding1', 'skill0', 'skill1']) {
      assert.equal(brain.getMemory(ids[key]).extraction_status, 'skipped', key);
    }
    assert.ok(prompt.includes(`<memory id="${ids.slack0}" source="slack" type="message" direction="inbound" sender="Colleague A"`));
    assert.ok(prompt.includes(`<memory id="${ids.imsg0}" source="imessage" type="message" direction="outbound" sender="TestOwner"`));

    const second = [];
    await think.runOnce({ placement: HOME_PLACEMENT, extractFn: async (memories) => { second.push(...memories.map((m) => m.id)); return []; } });
    assert.deepEqual(second, []);
  });

  it('metadata_json carries speaker/source/direction and an absent confidence is stored as 0.5', async () => {
    const m = brain.insertMemory({ source: 'imessage', memory_type: 'message', direction: 'outbound', content: 'I like espresso', timestamp: '2026-03-22T11:00:00Z' });
    await think.runOnce({ placement: HOME_PLACEMENT,
      extractFn: async () => [{ category: 'preference', subject: 'TestOwner', predicate: 'likes', object: 'espresso', source_memory_ids: [m.id] }],
    });
    const row = brain.findKnowledge({ subject: 'TestOwner' }).find((k) => k.object === 'espresso');
    assert.ok(row);
    assert.equal(row.confidence, 0.5);
    assert.deepEqual(JSON.parse(row.metadata_json), { speaker: 'TestOwner', source: 'imessage', direction: 'outbound' });
  });

  // The REAL extractKnowledge (stub provider client, never a live provider or manual capture)
  // driven by the REAL think tick. A malformed reply is a FAILURE for the source row, not a silent
  // empty extraction: the row stays retryable and a later, independently invoked tick with a valid
  // empty structured reply is what marks it done — with nothing written either time.
  it('a malformed reply marks the row failed (retryable, attempts=1); a later valid empty reply marks it done, writing nothing', async () => {
    seedRow('key-d18-malformed', EXTRACT_FROM_MS + 90);
    // Extraction runs as the `background` role, so the fixture brain carries that
    // role's `model_defaults` row -- an unset role is refused before the stub client is reached, which
    // would mask the parse failure this case asserts (the same seed tests-integration/think.test.js uses).
    const roleModel = 'claude-haiku-4-5-20251001';
    brain.upsertModelProvider({ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-anthropic-key' });
    brain.upsertModelRegistryEntry({
      id: `anthropic-default:${roleModel}`, providerId: 'anthropic-default', modelId: roleModel, displayName: 'Claude Haiku 4.5',
    });
    brain.setModelDefault('background', `anthropic-default:${roleModel}`);
    const { extractKnowledge } = require('../extraction/knowledge-extractor');
    const clientReply = (content) => ({ type: 'anthropic', chat: async () => ({ content }) });
    const extractThrough = (content) => (memories, owner, opts) => (
      extractKnowledge(memories, owner, { ...opts, client: clientReply(content) })
    );
    // A row is bound to its source by `source_memory_ids` (JSON text) — never by matching the object
    // against the seeded text, which normalization may rewrite.
    const SOURCE_ID = 'conversation-v2:key-d18-malformed';
    const knowledgeForSource = () => brain.getDb()
      .prepare('SELECT * FROM knowledge WHERE source_memory_ids LIKE ?').all(`%${SOURCE_ID}%`);
    const agentMemoryNotesForSource = () => brain.getDb()
      .prepare("SELECT * FROM knowledge WHERE extraction_method = 'agent-memory' AND source_memory_ids LIKE ?").all(`%${SOURCE_ID}%`);

    const failed = await think.runOnce({
      placement: HOME_PLACEMENT,
      extractFn: extractThrough('{"knowledge":"not-an-array"}'),
    });
    assert.deepEqual(extractionRow('key-d18-malformed'), { status: 'failed', attempts: 1 });
    assert.equal(failed.knowledgeExtracted, 0);
    assert.deepEqual(knowledgeForSource(), [], 'the failed tick writes no knowledge for this source');
    assert.deepEqual(agentMemoryNotesForSource(), [], 'the failed tick captures no note for this source');

    const second = await think.runOnce({
      placement: HOME_PLACEMENT,
      extractFn: extractThrough(JSON.stringify({ knowledge: [], classifications: [], agent_memory: [] })),
    });
    assert.equal(extractionRow('key-d18-malformed').status, 'done');
    assert.equal(second.knowledgeExtracted, 0, 'an empty reply extracts nothing');
    assert.equal(second.agentMemoryCaptured, 0, 'an empty reply captures no note');
    assert.deepEqual(knowledgeForSource(), [], 'the empty reply writes no knowledge for this source');
    assert.deepEqual(agentMemoryNotesForSource(), [], 'the empty reply captures no note for this source');
  });

  // A projection row is PRESENTED as the
  // owner's own decoded answer sections — never the harness envelope, the agent's question, the options
  // or the ids. The raw row object stays the batch/proof input and is never mutated.
  it('the extraction prompt renders a native reply\'s decoded answers only, and never mutates the raw row', () => {
    const REPLY_TAG = 'send_user_message_question_reply';
    const ANSWER_A = 'Yes, merge example-branch once the gate is green.';
    const ANSWER_B = 'Never push from a worker without the gate.';
    // The two short answers used for the blank-line display case below.
    const RULE_ONE = 'Rule one.';
    const RULE_TWO = 'Rule two.';
    const QUESTION = 'Should I merge example-branch now?';
    const raw = `<${REPLY_TAG}>${JSON.stringify([
      { answer: ANSWER_A, question: QUESTION, questionItemId: 'q1' },
      { answer: ANSWER_B, question: QUESTION, questionItemId: 'q2' },
    ])}</${REPLY_TAG}>`;
    const row = {
      id: 'conversation-v2:key-wrapper', source: 'ctm', memory_type: 'coding_session_user_message',
      content: raw, kind: 'user_prompt', direction: 'outbound', sender: 'TestOwner',
      timestamp: '2026-03-22T10:00:00Z',
    };
    const prompt = buildExtractionPrompt([row], 'TestOwner');
    assert.ok(prompt.includes(ANSWER_A), 'the owner\'s decoded answer is presented');
    assert.ok(prompt.includes(ANSWER_B), 'each decoded answer is presented');
    assert.equal(prompt.includes(QUESTION), false, 'the agent\'s own question is never rendered as owner text');
    assert.equal(prompt.includes('questionItemId'), false, 'no wrapper field or id is rendered');
    assert.equal(prompt.includes(REPLY_TAG), false, 'the harness envelope itself is never rendered');
    assert.equal(row.content, raw, 'the raw row object is not mutated: it stays the batch/proof input');

    // A TWO-answer reply is DISPLAYED as its decoded sections joined by a blank line. That rendered
    // text is exactly what a model can copy back, so it is asserted here verbatim — and the validator
    // and the write door refuse it as an assertion, because it is no single answer's words (the helper
    // contracts assert that refusal: `agent-memory-faithfulness-contracts.js` and
    // `agent-memory-write-fidelity-contracts.js`).
    const twoAnswers = `<${REPLY_TAG}>${JSON.stringify([
      { answer: RULE_ONE, question: QUESTION, questionItemId: 'q1' },
      { answer: RULE_TWO, question: QUESTION, questionItemId: 'q2' },
    ])}</${REPLY_TAG}>`;
    const twoPrompt = buildExtractionPrompt([{ ...row, id: 'conversation-v2:key-two', content: twoAnswers }], 'TestOwner');
    assert.ok(twoPrompt.includes('Rule one.\n\nRule two.'),
      'the display joins the decoded answers with a blank line — the string the model is shown');
    assert.equal(twoPrompt.includes('Rule one.Rule two.'), false, 'never a raw concatenation of the answers');
    assert.equal(twoPrompt.includes(QUESTION), false, 'the agent question stays out of the display');

    // A plain projection row (no reserved tag) renders byte-identically to before — exactly one section.
    const plain = { ...row, id: 'conversation-v2:key-plain', content: 'I always use tabs in this repository.' };
    assert.ok(buildExtractionPrompt([plain], 'TestOwner').includes('I always use tabs in this repository.'));

    // A malformed wrapper renders NOTHING: never a fallback to the envelope, which carries the question.
    const broken = { ...row, id: 'conversation-v2:key-broken', content: `<${REPLY_TAG}>not json</${REPLY_TAG}>` };
    const brokenPrompt = buildExtractionPrompt([broken], 'TestOwner');
    assert.equal(brokenPrompt.includes(QUESTION), false);
    assert.equal(brokenPrompt.includes('not json'), false);
    // A non-projection memory of the same shape keeps the historical rendering exactly.
    const plainMemory = { id: 'm-plain', source: 'slack', memory_type: 'message', content: raw, direction: 'inbound' };
    assert.ok(buildExtractionPrompt([plainMemory], 'TestOwner').includes(REPLY_TAG),
      'only a conversation-v2 projection row is projected');
  });
});

// ── Automatic durable capture from human projection rows ────────────────────────────────────
// The model's `agent_memory` array is a FIXTURE here (no provider, no live-quality claim); the
// parser, the scope resolver, the scoped writer and the think transaction are all real.
// NOT every case seeds canonical Chat rows: `seedPrompt` (below) seeds a real conversation
// session + turn so its provenance resolves, while one case drives the REAL subscriber writer
// (applyConversationFeedPage) and deliberately has NO conversation_sessions / conversation_turns rows
// at all — that is the production shape the fix restored, and it publishes its note through the
// CTM-projection registrar instead of the canonical Chat one.


// The automatic durable-capture contracts (fixtures, parser, writer, think
// transaction, replay receipt) live in their own cohesive helper so this entry stays inside the
// per-file cap. Registered ONCE here, inside the same process and temp brain.
const { registerProjectionCaptureContracts } = require('./helpers/agent-memory-projection-capture-contracts');

// `seedRow` and `extractionRow` are this file's own fixture helpers (they drive the projection store
// and the extraction ledger), so they ride the registration rather than being copied.
registerProjectionCaptureContracts({
  describe, it, before, after, assert, setExtractFromMs, harnessRel: HARNESS_REL, seedRow, extractionRow,
});
