const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { buildExtractionPrompt, parseExtractionResponse } = require('../extraction/knowledge-extractor.js');
const runtimeHealth = require('../lib/runtime-health');
const { resolveVerdicts } = require('../extraction/consolidation');
// The faithful-formation contracts. The helper owns the CASES and is
// registered ONCE here (criterion 7), so this coverage adds no new `.test.js` file.
const { registerAgentMemoryFaithfulnessContracts } = require('./helpers/agent-memory-faithfulness-contracts');

// ── Task 9: Knowledge Extractor ─────────────────────────────────────────

describe('buildExtractionPrompt', () => {
  const memories = [
    { id: 'm1', source: 'slack', timestamp: '2026-03-22T10:00:00Z', content: 'I prefer SQLite for small projects' },
    { id: 'm2', source: 'email', timestamp: '2026-03-22T11:00:00Z', content: 'Alice is my colleague on the infra team' },
  ];

  it('includes owner name in prompt', () => {
    const prompt = buildExtractionPrompt(memories, 'Test Owner');
    assert.ok(prompt.includes('Test Owner'), 'prompt should include owner name');
  });

  it('includes memory content', () => {
    const prompt = buildExtractionPrompt(memories, 'Test Owner');
    assert.ok(prompt.includes('I prefer SQLite for small projects'), 'prompt should include memory content');
    assert.ok(prompt.includes('Alice is my colleague on the infra team'), 'prompt should include all memory content');
  });

  it('includes memory IDs', () => {
    const prompt = buildExtractionPrompt(memories, 'Test Owner');
    assert.ok(prompt.includes('m1'), 'prompt should include memory id m1');
    assert.ok(prompt.includes('m2'), 'prompt should include memory id m2');
  });

  it('normalizes structured memory content instead of throwing', () => {
    const prompt = buildExtractionPrompt([
      {
        id: 'm3',
        source: 'fixture',
        timestamp: '2026-03-22T12:00:00Z',
        content: { text: 'Use bounded structured previews', nested: { ok: true } },
      },
    ], 'Test Owner');
    assert.match(prompt, /Use bounded structured previews/);
    assert.match(prompt, /"nested"/);
  });
});

describe('parseExtractionResponse', () => {
  const validResponse = JSON.stringify([
    { category: 'technical', subject: 'Test Owner', predicate: 'prefers', object: 'SQLite', confidence: 0.85, source_memory_ids: ['m1'] },
    { category: 'relationship', subject: 'Alice', predicate: 'is', object: 'colleague', confidence: 0.6, source_memory_ids: ['m2'] },
  ]);

  it('parses valid JSON array and returns knowledge entries', () => {
    const result = parseExtractionResponse(validResponse);
    assert.equal(result.knowledge.length, 2);
    assert.equal(result.knowledge[0].category, 'technical');
    assert.equal(result.knowledge[0].subject, 'Test Owner');
    assert.equal(result.knowledge[0].predicate, 'prefers');
    assert.equal(result.knowledge[0].object, 'SQLite');
    assert.equal(result.knowledge[0].confidence, 0.85);
    assert.deepEqual(result.knowledge[0].source_memory_ids, ['m1']);
    assert.equal(result.knowledge[1].category, 'relationship');
    assert.deepEqual(result.classifications, []);
  });

  it('returns empty arrays for invalid JSON', () => {
    const result = parseExtractionResponse('not valid json');
    assert.deepEqual(result.knowledge, []);
    assert.deepEqual(result.classifications, []);
    assert.deepEqual(result.rejected, []);
    // The capture lane is an additive key on the same response object.
    assert.deepEqual(result.agentMemory, []);
    assert.deepEqual(result.agentMemoryRejected, {});
  });

  // The DEFAULT stays backward compatible — a direct caller keeps the historical lossy answer
  // (empty arrays), including for an unreadable ROOT shape, which today is not even a distinct case.
  it('default parsing is unchanged — an unreadable root shape still answers empty arrays, never a throw', () => {
    for (const text of ['{"unexpected":1}', '{"knowledge":"not-an-array"}', 'null', 'true', '42', '[]', '{}']) {
      const result = parseExtractionResponse(text);
      assert.deepEqual(result.knowledge, [], text);
      assert.deepEqual(result.classifications, [], text);
      assert.deepEqual(result.agentMemory, [], text);
      assert.deepEqual(result.agentMemoryRejected, {}, text);
    }
  });

  describe('strict parsing', () => {
    const INVALID = 'KNOWLEDGE_EXTRACTION_INVALID_RESPONSE';
    const strict = (text, opts = {}) => parseExtractionResponse(text, { strict: true, ...opts });
    // Every strict failure is ONE fixed, content-free error: the code, the message and nothing else.
    const assertInvalid = (fn, label) => {
      assert.throws(fn, (err) => {
        assert.equal(err.code, INVALID, label);
        assert.equal(err.message, INVALID, label);
        return true;
      }, label);
    };

    it('strict throws the fixed content-free error for invalid syntax, a blank/empty reply and a non-string reply', () => {
      for (const text of ['not valid json', '', '   ', null, undefined, 42, true, [], {}, { body: 'raw reply text' }]) {
        assertInvalid(() => strict(text), `reply ${JSON.stringify(text)}`);
      }
    });

    it('strict rejects a non-string reply BEFORE touching it — a boxed String and an object with its own trim() neither parse nor run', () => {
      // `text.trim()` would have accepted a boxed `new String('[]')` and, worse, CALLED whatever
      // `trim` method the handed-in object exposes. The type guard must therefore run before any property
      // or method access on the reply.
      let trimCalls = 0;
      const boxed = new String('[]');
      const fakeReply = { trim: () => { trimCalls += 1; return '[]'; } };

      assertInvalid(() => strict(boxed), 'boxed String reply');
      assertInvalid(() => strict(fakeReply), 'object with its own trim()');
      assert.equal(trimCalls, 0, "the reply object's own trim() is never called");

      // Default (non-strict) compatibility is unchanged: the historical coercion still parses a boxed String.
      assert.deepEqual(parseExtractionResponse(boxed).knowledge, []);
    });

    it('strict throws for an unreadable ROOT shape (no recognized array field, or a recognized field that is not an array)', () => {
      for (const text of [
        '{"model":"claude"}',
        '{"notes":[]}',
        'null',
        'false',
        '7',
        '"a string reply"',
        '{"knowledge":"nope"}',
        '{"knowledge":null}',
        '{"classifications":{}}',
        '{"knowledge":[],"agent_memory":{"note":"x"}}',
      ]) {
        assertInvalid(() => strict(text), `reply ${text}`);
      }
    });

    it('strict does not attach raw reply or parser details', () => {
      // Fictional markers carried INSIDE the malformed reply: its body text, a private-looking path and
      // a credential-looking token. None of them may ride on the error. The error's own `stack`
      // legitimately names the throwing MODULE (this repo's files), which is not input leakage — so the
      // module-location assertion below is what separates the two.
      const replyBody = 'SENSITIVE-REPLY-BODY-9f13c7';
      const replyPath = '/private/owner/malformed-reply-9f13c7.json';
      const replyCredential = 'sk-fake-credential-9f13c7';
      const reply = `{ "knowledge": "${replyBody}", "debug_path": "${replyPath}", "api_key": "${replyCredential}" `;
      let caught = null;
      try { strict(reply); } catch (err) { caught = err; }
      assert.ok(caught, 'an unreadable reply must throw in strict mode');
      assert.equal(caught.code, 'KNOWLEDGE_EXTRACTION_INVALID_RESPONSE');
      assert.equal(caught.message, 'KNOWLEDGE_EXTRACTION_INVALID_RESPONSE');
      assert.deepEqual(Object.keys(caught).sort(), ['code'], 'the error carries the code and nothing else');
      const serialized = JSON.stringify(caught, Object.getOwnPropertyNames(caught));
      const stack = String(caught.stack || '');
      for (const [label, marker] of [['reply body', replyBody], ['reply path', replyPath], ['reply credential', replyCredential]]) {
        assert.equal(serialized.includes(marker), false, `${label} must not be in the error's own properties`);
        assert.equal(stack.includes(marker), false, `${label} must not be in the error's stack`);
      }
      // Normal stacks are preserved: they name the module that threw, never the reply's own content.
      assert.ok(stack.includes('knowledge-extractor.js'), 'the ordinary module stack location is kept');
    });

    it('strict never forwards a caught object that copies the code — a colliding getter still yields a fresh fixed error', () => {
      const replyMarker = 'RAW-REPLY-COLLISION-SECRET-4b21';
      let thrownByGetter = null;
      // A controlled parser option standing in for a caller-supplied map: reaching it throws an Error
      // that (a) COPIES our fixed code and (b) carries raw reply text in its own fields. Forwarding that
      // object just because its `code` matches would leak exactly what the contract keeps out.
      const options = {
        batchIds: ['m1'],
        ownerName: 'TestOwner',
        memoriesById: {
          get: () => {
            thrownByGetter = new Error(`raw reply: {"object":"${replyMarker}"}`);
            thrownByGetter.code = 'KNOWLEDGE_EXTRACTION_INVALID_RESPONSE';
            thrownByGetter.raw_reply = replyMarker;
            thrownByGetter.source_text = replyMarker;
            throw thrownByGetter;
          },
        },
      };
      const payload = JSON.stringify({
        knowledge: [{
          category: 'preference', subject: 'TestOwner', predicate: 'prefers', object: 'vim',
          confidence: 0.9, source_memory_ids: ['m1'],
        }],
        classifications: [],
      });

      let caught = null;
      try { strict(payload, options); } catch (err) { caught = err; }
      assert.ok(thrownByGetter, 'the controlled getter was reached, so the collision really happened');
      assert.ok(caught, 'the strict parse throws');
      assert.notEqual(caught, thrownByGetter, 'the caught object is never forwarded');
      assert.equal(caught.code, 'KNOWLEDGE_EXTRACTION_INVALID_RESPONSE');
      assert.equal(caught.message, 'KNOWLEDGE_EXTRACTION_INVALID_RESPONSE');
      assert.deepEqual(Object.keys(caught).sort(), ['code'], 'only the fixed code — no forwarded raw fields');
      const serialized = JSON.stringify(caught, Object.getOwnPropertyNames(caught));
      assert.equal(serialized.includes(replyMarker), false, "no raw reply text in the error's own properties");
      assert.equal(String(caught.stack || '').includes(replyMarker), false, 'no raw reply text in the stack');
    });

    it('strict accepts valid legacy arrays, fenced JSON and structured objects — including deliberate empty arrays', () => {
      const legacy = strict(validResponse);
      assert.equal(legacy.knowledge.length, 2);
      assert.equal(legacy.knowledge[0].object, 'SQLite');
      assert.deepEqual(strict('[]').knowledge, [], 'a deliberate empty legacy array is not a failure');

      const fenced = strict('```json\n' + validResponse + '\n```');
      assert.equal(fenced.knowledge.length, 2);

      const empty = strict(JSON.stringify({ knowledge: [], classifications: [], agent_memory: [] }));
      assert.deepEqual(empty.knowledge, []);
      assert.deepEqual(empty.classifications, []);
      assert.deepEqual(empty.agentMemory, []);

      // Any ONE recognized array field is a readable structured reply (knowledge is simply absent).
      assert.deepEqual(strict('{"classifications":[]}').knowledge, []);
      assert.deepEqual(strict('{"agent_memory":[]}').classifications, []);
      const structured = strict(JSON.stringify({
        knowledge: [{ category: 'technical', subject: 'Owner', predicate: 'uses', object: 'SQLite', confidence: 0.9, source_memory_ids: ['m1'] }],
        classifications: [{ memory_id: 'm1', domain: 'technical', topic: 'db' }],
      }));
      assert.equal(structured.knowledge.length, 1);
      assert.equal(structured.classifications.length, 1);
    });

    it('strict keeps per-entry semantics — a rejected entry is filtered or refused, never thrown for', () => {
      const missing = strict(JSON.stringify({ knowledge: [{ category: 'technical' }], classifications: [] }));
      assert.deepEqual(missing.knowledge, []);

      const inbound = { id: 'in1', source: 'slack', direction: 'inbound', participants: 'Colleague A', content: 'I prefer vim' };
      const refused = strict(JSON.stringify({
        knowledge: [{
          category: 'preference', subject: 'TestOwner', predicate: 'prefers', object: 'vim',
          confidence: 0.9, source_memory_ids: ['in1'],
        }],
        classifications: [],
      }), { batchIds: ['in1'], ownerName: 'TestOwner', memoriesById: new Map([['in1', inbound]]) });
      assert.deepEqual(refused.knowledge, []);
      assert.equal(refused.rejected[0].reason, 'owner_attribution');
    });
  });

  it('handles JSON wrapped in markdown code fences', () => {
    const wrapped = '```json\n' + validResponse + '\n```';
    const result = parseExtractionResponse(wrapped);
    assert.equal(result.knowledge.length, 2);
    assert.equal(result.knowledge[0].category, 'technical');
    assert.equal(result.knowledge[1].subject, 'Alice');
  });

  it('filters entries missing required fields', () => {
    const partial = JSON.stringify([
      { category: 'technical', subject: 'Test Owner', predicate: 'prefers', object: 'SQLite', confidence: 0.85, source_memory_ids: ['m1'] },
      { category: 'technical', subject: 'Test Owner' }, // missing predicate and object
    ]);
    const result = parseExtractionResponse(partial);
    assert.equal(result.knowledge.length, 1);
    assert.equal(result.knowledge[0].object, 'SQLite');
  });

  it('parses new format with knowledge + classifications', () => {
    const newFormat = JSON.stringify({
      knowledge: [
        { category: 'technical', subject: 'Owner', predicate: 'uses', object: 'SQLite', confidence: 0.9, source_memory_ids: ['m1'] },
      ],
      classifications: [
        { memory_id: 'm1', domain: 'technical', topic: 'database' },
        { memory_id: 'm2', domain: 'work', topic: 'deployment' },
      ],
    });
    const result = parseExtractionResponse(newFormat);
    assert.equal(result.knowledge.length, 1);
    assert.equal(result.knowledge[0].subject, 'Owner');
    assert.equal(result.classifications.length, 2);
    assert.equal(result.classifications[0].domain, 'technical');
    assert.equal(result.classifications[1].topic, 'deployment');
  });

  it('filters non-scalar knowledge fields before SQLite writes', () => {
    const response = JSON.stringify({
      knowledge: [
        { category: 'technical', subject: 'Owner', predicate: 'uses', object: { nested: 'bad' }, confidence: 0.9, source_memory_ids: ['m1'] },
        { category: 'technical', subject: 'Owner', predicate: ['uses'], object: 'SQLite', confidence: 0.9, source_memory_ids: ['m1'] },
        { category: 'technical', subject: 'Owner', predicate: 'uses', object: 'SQLite', confidence: 'not-a-number', source_memory_ids: ['m1', { bad: true }, 'm1', 42] },
      ],
      classifications: [
        { memory_id: ['m1'], domain: 'technical', topic: 'database' },
        { memory_id: 'm2', domain: 'work', topic: { nested: 'bad' } },
      ],
    });

    const result = parseExtractionResponse(response);
    assert.equal(result.knowledge.length, 1);
    assert.equal(result.knowledge[0].object, 'SQLite');
    assert.equal(result.knowledge[0].confidence, 0.5);
    assert.deepEqual(result.knowledge[0].source_memory_ids, ['m1', '42']);
    assert.equal(result.classifications.length, 1);
    assert.equal(result.classifications[0].memory_id, 'm2');
    assert.equal(result.classifications[0].topic, null);
  });
});

// ── Task 10: Think Loop ─────────────────────────────────────────────────

const { before, after } = require('node:test');
const path = require('path');
const fs = require('fs');
const os = require('os');
const brain = require('../brain');
const think = require('../loops/think');

describe('think loop', () => {
  const ownerName = 'TestOwner';
  let tmpDir;

  const mockExtract = async (memories, ownerName) => [
    {
      category: 'technical',
      subject: ownerName,
      predicate: 'prefers',
      object: 'early returns over nested conditionals',
      confidence: 0.85,
      source_memory_ids: memories.map(m => m.id),
    },
  ];

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-think-test-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', ownerName);
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('processes pending memories and returns correct counts', async () => {
    brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'I always use early returns', timestamp: '2026-03-22T10:00:00Z',
    });
    brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'Nested conditionals are hard to read', timestamp: '2026-03-22T10:01:00Z',
    });

    const result = await think.runOnce({ extractFn: mockExtract });
    assert.equal(result.memoriesProcessed, 2);
    assert.equal(result.knowledgeExtracted, 1);
  });

  it('stores extracted knowledge in the brain', () => {
    const entries = brain.findKnowledge({ subject: ownerName });
    assert.ok(entries.length > 0, 'should have knowledge entries for owner');
    const match = entries.find(e => e.predicate === 'prefers' && e.object === 'early returns over nested conditionals');
    assert.ok(match, 'should find the extracted knowledge entry');
  });

  it('marks processed memories as done', () => {
    const done = brain.listMemories({ extractionStatus: 'done' });
    assert.equal(done.length, 2, 'both memories should be marked done');
  });

  it('marks memories as failed when extractFn throws', async () => {
    brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'This will fail extraction', timestamp: '2026-03-22T11:00:00Z',
    });

    const result = await think.runOnce({
      extractFn: () => { throw new Error('API down'); },
    });

    assert.equal(result.memoriesProcessed, 1);
    assert.equal(result.knowledgeExtracted, 0);

    const failed = brain.listMemories({ extractionStatus: 'failed' });
    assert.equal(failed.length, 1, 'the memory should be marked failed');

    // A tick whose extraction THREW still persists its normal checkpoint, carrying the
    // fixed capture-stage object with committed=false and every count zero — the failure is named by
    // `committed`, never by an invented reason, and nothing is carried over from the previous tick.
    assert.deepEqual(JSON.parse(brain.getCheckpoint('think').metadata).agent_memory, {
      candidates: 0, parse_rejected: 0, plan_rejected: 0,
      deferred_sources: 0, captured: 0, writer_rejected: 0, committed: false,
    });
  });

  // The REAL extractKnowledge over a REAL brain, driven by a stub provider client (no live
  // provider, no manual capture). A malformed reply used to parse to `[]` and the tick then marked
  // every source `done` — the statement was lost silently. It must instead leave the source failed
  // (and therefore retryable), and a LATER independently invoked tick with a valid empty
  // structured reply marks it done with nothing written.
  describe('malformed extraction reply', () => {
    const { extractKnowledge, KNOWLEDGE_EXTRACTION_INVALID_RESPONSE } = require('../extraction/knowledge-extractor.js');
    // Extraction runs as the `background` role, so the fixture brain must carry that role's
    // `model_defaults` row — an unset role is refused (RoleModelError) before the stubbed provider is
    // ever reached, which would mask the parse-failure behaviour these cases assert.
    before(() => {
      const roleModel = 'claude-haiku-4-5-20251001';
      brain.upsertModelProvider({ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-anthropic-key' });
      brain.upsertModelRegistryEntry({
        id: `anthropic-default:${roleModel}`, providerId: 'anthropic-default', modelId: roleModel, displayName: 'Claude Haiku 4.5',
      });
      brain.setModelDefault('background', `anthropic-default:${roleModel}`);
    });
    const clientReply = (content, calls = []) => ({
      type: 'anthropic',
      chat: async (request) => { calls.push(request); return { content }; },
    });
    const extractThrough = (content, calls) => (memories, owner, opts) => (
      extractKnowledge(memories, owner, { ...opts, client: clientReply(content, calls) })
    );
    // A knowledge row is bound to its source by `source_memory_ids` (JSON text), never by matching the
    // object against the input sentence — normalization may rewrite the object.
    const knowledgeForSource = (id) => brain.getDb()
      .prepare('SELECT * FROM knowledge WHERE source_memory_ids LIKE ?').all(`%${id}%`);
    const agentMemoryNotesForSource = (id) => brain.getDb()
      .prepare("SELECT * FROM knowledge WHERE extraction_method = 'agent-memory' AND source_memory_ids LIKE ?").all(`%${id}%`);

    // ONE causal case: the SAME seeded source is failed by the malformed reply and then completed by a
    // later, independently invoked tick with a valid empty structured reply. It seeds its own row and
    // depends on no other case.
    it('a malformed reply fails the source (retryable, attempts=1) and a later valid empty reply marks it done — nothing written either time', async () => {
      const mem = brain.insertMemory({
        source: 'memda-chat', memory_type: 'observation',
        content: 'A durable statement the model failed to read back', timestamp: '2026-03-22T12:40:00Z',
      });
      const failedCalls = [];
      const failedTick = await think.runOnce({ extractFn: extractThrough('this is not JSON at all', failedCalls) });

      assert.equal(failedCalls.length, 1, 'the stub provider served the extraction call');
      assert.equal(failedTick.knowledgeExtracted, 0);
      assert.ok(failedTick.memoriesProcessed >= 1, 'the malformed-reply source was in the batch');
      assert.equal(brain.getMemory(mem.id).extraction_status, 'failed');
      assert.equal(brain.getMemory(mem.id).extraction_attempts, 1, 'a failed tick counts one attempt');
      assert.equal(brain.listMemories({ extractionStatus: 'done' }).some((m) => m.id === mem.id), false, 'never done');
      assert.deepEqual(knowledgeForSource(mem.id), [], 'the failed tick writes no knowledge for this source');
      assert.deepEqual(agentMemoryNotesForSource(mem.id), [], 'the failed tick captures no note for this source');
      // The existing retry policy is untouched: a failed source with < 3 attempts is re-selected.
      assert.ok(brain.listMemories({ extractionRetryable: true }).some((m) => m.id === mem.id), 'still retryable');

      const doneCalls = [];
      const doneTick = await think.runOnce({
        extractFn: extractThrough(JSON.stringify({ knowledge: [], classifications: [], agent_memory: [] }), doneCalls),
      });

      assert.equal(doneCalls.length, 1, 'the later tick made its own extraction call');
      assert.equal(doneTick.knowledgeExtracted, 0, 'a deliberate empty reply extracts nothing');
      assert.equal(brain.getMemory(mem.id).extraction_status, 'done');
      assert.equal(brain.listMemories({ extractionStatus: 'failed' }).some((m) => m.id === mem.id), false, 'no longer failed');
      assert.deepEqual(knowledgeForSource(mem.id), [], 'the empty reply writes no knowledge for this source');
      assert.deepEqual(agentMemoryNotesForSource(mem.id), [], 'the empty reply captures no note for this source');
    });

    it('the malformed-reply failure is the fixed content-free code', async () => {
      const calls = [];
      const memories = [{ id: 'm-anything', content: 'anything' }];
      await assert.rejects(
        () => extractKnowledge(memories, ownerName, { client: clientReply('{ broken JSON', calls) }),
        (err) => {
          assert.equal(err.code, KNOWLEDGE_EXTRACTION_INVALID_RESPONSE);
          assert.equal(err.message, KNOWLEDGE_EXTRACTION_INVALID_RESPONSE);
          return true;
        },
      );
    });
  });

  it('a failed memory with fewer than 3 attempts is re-selected; with 3 it is not', async () => {
    const mem = brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'Retry selection after failed extraction', timestamp: '2026-03-22T12:30:00Z',
    });
    const legacy = brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'Legacy failed row with no attempts recorded', timestamp: '2026-03-22T12:31:00Z',
    });
    brain.getDb().prepare("UPDATE memories SET extraction_status = 'failed', extraction_attempts = 0 WHERE id = ?").run(legacy.id);
    assert.ok(!brain.listMemories({ extractionRetryable: true }).some((m) => m.id === legacy.id), 'legacy failed row (0 attempts) is not selected');
    brain.updateMemoryExtraction(mem.id, 'failed');
    assert.equal(brain.getMemory(mem.id).extraction_attempts, 1, 'a failure counts one attempt');
    const ids = () => brain.listMemories({ extractionRetryable: true }).map((m) => m.id);
    assert.ok(ids().includes(mem.id), 'failed with 1 attempt is re-selected');
    brain.updateMemoryExtraction(mem.id, 'failed');
    assert.ok(ids().includes(mem.id), 'failed with 2 attempts is re-selected');
    brain.updateMemoryExtraction(mem.id, 'failed');
    assert.equal(brain.getMemory(mem.id).extraction_attempts, 3);
    assert.ok(!ids().includes(mem.id), 'failed with 3 attempts is not re-selected');
    assert.ok(!brain.listMemories({ extractionStatus: 'pending' }).some((m) => m.id === mem.id), "'pending' keeps its meaning");
    brain.updateMemoryExtraction(mem.id, 'done');
    assert.equal(brain.getMemory(mem.id).extraction_attempts, 3, 'only failures increment');
  });

  it('counts and reports per-row classification write failures without aborting the loop', async () => {
    const inserted = brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'Classification failure should be visible in the think summary',
      timestamp: '2026-03-22T11:15:00Z',
    });
    const entries = [];
    entries._classifications = [{ memory_id: inserted.id, domain: 'technical', topic: 'testing' }];
    const original = brain.updateMemoryClassification;
    brain.updateMemoryClassification = () => { throw new Error('classification write failed'); };
    try {
      const result = await think.runOnce({
        extractFn: async () => entries,
      });
      assert.equal(result.failures.classification_writes, 1);
    } finally {
      brain.updateMemoryClassification = original;
    }
  });

  it('records phase metrics when runtime diagnostics are enabled', async () => {
    const oldDiagnostics = process.env.MEMDA_RUNTIME_DIAGNOSTICS;
    const oldPerf = process.env.MEMDA_PERF_LOGS;
    try {
      process.env.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      process.env.MEMDA_PERF_LOGS = '0';
      runtimeHealth._resetForTests();
      brain.insertMemory({
        source: 'memda-chat', memory_type: 'observation',
        content: 'Please remember that phase metrics should stay bounded',
        timestamp: '2026-03-22T11:30:00Z',
      });

      await think.runOnce({ extractFn: mockExtract });

      const names = runtimeHealth.snapshot({ topLimit: 20, recentLimit: 20 }).operations.map((op) => op.name);
      assert.ok(names.includes('think.phase.extract'));
      assert.ok(names.includes('think.phase.db_write'));
      assert.ok(names.includes('think.phase.entity_linking'));
      assert.ok(names.includes('think.phase.checkpoint'));
    } finally {
      runtimeHealth._resetForTests();
      if (oldDiagnostics === undefined) delete process.env.MEMDA_RUNTIME_DIAGNOSTICS;
      else process.env.MEMDA_RUNTIME_DIAGNOSTICS = oldDiagnostics;
      if (oldPerf === undefined) delete process.env.MEMDA_PERF_LOGS;
      else process.env.MEMDA_PERF_LOGS = oldPerf;
    }
  });

  it('returns zeros when no pending memories exist', async () => {
    const result = await think.runOnce({ extractFn: mockExtract });
    assert.equal(result.memoriesProcessed, 0);
    assert.equal(result.knowledgeExtracted, 0);
  });
});

// ── Task 3: Contradiction Integration ────────────────────────────────────

describe('think loop - contradictions', () => {
  const ownerName = 'ContraOwner';
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-contra-test-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', ownerName);
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Stub LLM for the verdict pass: answers every candidate listed in the prompt with `verdict`.
  const verdictWith = (verdict) => (entries, deps) => resolveVerdicts(entries, {
    ...deps,
    completeForRole: async ({ messages }) => {
      const out = [];
      let index = -1;
      for (const line of messages[0].content.split('\n')) {
        const entry = line.match(/<new_entry index="(\d+)">/);
        if (entry) index = Number(entry[1]);
        const cand = line.match(/<existing_knowledge id="([^"]+)">/);
        if (cand) out.push({ entry_index: index, candidate_id: cand[1], verdict, reason: 'stub' });
      }
      return { content: JSON.stringify(out) };
    },
  });

  it('a high-confidence entry the model says supersedes replaces the old row silently (no question)', async () => {
    const oldK = brain.insertKnowledge({
      category: 'preference',
      subject: ownerName,
      predicate: 'prefers_db',
      object: 'MySQL',
      confidence: 0.8,
    });

    brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'Actually I now prefer SQLite', timestamp: '2026-03-22T12:00:00Z',
    });

    const mockExtract = async (memories) => [{
      category: 'preference',
      subject: ownerName,
      predicate: 'prefers_db',
      object: 'SQLite',
      confidence: 0.9,
      source_memory_ids: memories.map(m => m.id),
    }];

    const result = await think.runOnce({ extractFn: mockExtract, verdictFn: verdictWith('supersedes') });
    assert.equal(result.superseded, 1);

    const questions = brain.listQuestions({ question_type: 'contradiction' });
    assert.equal(questions.length, 0, 'a confident supersede should NOT create a question');

    const oldKnowledge = brain.getKnowledge(oldK.id);
    assert.equal(oldKnowledge.status, 'superseded', 'old knowledge should be superseded');
    assert.ok(oldKnowledge.superseded_by, 'should have superseded_by set');
  });

  it('inserts knowledge normally when no contradictions found', async () => {
    brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'I like hiking', timestamp: '2026-03-22T13:00:00Z',
    });

    const mockExtract = async (memories) => [{
      category: 'personal',
      subject: ownerName,
      predicate: 'enjoys',
      object: 'hiking',
      confidence: 0.7,
      source_memory_ids: memories.map(m => m.id),
    }];

    const questionsBefore = brain.listQuestions({ question_type: 'contradiction' }).length;

    await think.runOnce({ extractFn: mockExtract });

    const questionsAfter = brain.listQuestions({ question_type: 'contradiction' }).length;
    assert.equal(questionsAfter, questionsBefore, 'no new contradiction questions should be created');

    const hiking = brain.findKnowledge({ subject: ownerName, predicate: 'enjoys' });
    assert.ok(hiking.length > 0, 'hiking knowledge should be inserted');
  });

  it('a LOW-confidence entry against a confident row is added beside it and asks one question', async () => {
    const oldK = brain.insertKnowledge({
      category: 'work',
      subject: ownerName,
      predicate: 'works_at',
      object: 'CompanyA',
      confidence: 0.9,
    });

    brain.insertMemory({
      source: 'memda-chat', memory_type: 'observation',
      content: 'I now work at CompanyB', timestamp: '2026-03-22T14:00:00Z',
    });

    const mockExtract = async (memories) => [{
      category: 'work',
      subject: ownerName,
      predicate: 'works_at',
      object: 'CompanyB',
      confidence: 0.2, // below existing 0.9 by more than the guard
      source_memory_ids: memories.map(m => m.id),
    }];

    await think.runOnce({ extractFn: mockExtract, verdictFn: verdictWith('supersedes') });

    const questions = brain.listQuestions({ question_type: 'contradiction' })
      .filter(q => q.question.includes('CompanyA') && q.question.includes('CompanyB'));
    assert.equal(questions.length, 1, 'confidence guard should create exactly one question');
    assert.equal(questions[0].status, 'pending');

    // Both rows stay active until the owner answers.
    assert.equal(brain.getKnowledge(oldK.id).status, 'active');
    assert.equal(brain.findKnowledge({ subject: ownerName, predicate: 'works_at', status: 'active' }).length, 2);
  });
});

// ── Knowledge graph extraction input contract ─────────────────────

describe('extraction input contract', () => {
  const OWNER = 'Example Owner';

  describe('parseExtractionResponse validation', () => {
    const inbound = { id: 'in1', source: 'slack', direction: 'inbound', participants: 'Colleague A', content: 'I prefer vim' };
    const opts = (extra = {}) => ({ batchIds: ['in1', 'm2'], ownerName: OWNER, memoriesById: new Map([['in1', inbound]]), ...extra });
    const triple = (o = {}) => ({ category: 'preference', subject: OWNER, predicate: 'prefers', object: 'vim', confidence: 0.9, source_memory_ids: ['in1'], ...o });
    const parse = (entries, o) => parseExtractionResponse(JSON.stringify({ knowledge: entries, classifications: [] }), o);

    it('owner subject from an inbound memory that does not name the owner is rejected; naming the first name accepts', () => {
      const r = parse([triple()], opts());
      assert.equal(r.knowledge.length, 0);
      assert.equal(r.rejected[0].reason, 'owner_attribution');
      const named = { ...inbound, content: 'Example, I prefer vim' };
      const ok = parse([triple()], opts({ memoriesById: new Map([['in1', named]]) }));
      assert.equal(ok.knowledge.length, 1);
    });

    it('a fourth triple citing one memory is rejected per_memory_cap', () => {
      const r = parse([1, 2, 3, 4].map((i) => triple({ subject: 'Colleague A', object: `v${i}` })), opts());
      assert.equal(r.knowledge.length, 3);
      assert.deepEqual(r.rejected.map((x) => x.reason), ['per_memory_cap']);
      assert.equal(r.rejected[0].entry.object, 'v4');
    });

    it('an object over 200 chars is rejected, not truncated', () => {
      const r = parse([triple({ subject: 'Colleague A', object: 'x'.repeat(300) })], opts());
      assert.equal(r.knowledge.length, 0);
      assert.equal(r.rejected[0].reason, 'object_length');
    });

    it('source ids outside the batch', () => {
      const alone = parse([triple({ subject: 'Colleague A', source_memory_ids: ['not-in-batch'] })], opts());
      assert.equal(alone.rejected[0].reason, 'source_ids_outside_batch');
      const mixed = parse([triple({ subject: 'Colleague A', source_memory_ids: ['not-in-batch', 'in1'] })], opts());
      assert.deepEqual(mixed.knowledge[0].source_memory_ids, ['in1']);
    });

    it('confidence below 0.5 (including 0) is rejected; absent confidence is kept', () => {
      const r = parse([triple({ subject: 'Colleague A', confidence: 0 }), triple({ subject: 'Colleague A', confidence: undefined })], opts());
      assert.deepEqual(r.rejected.map((x) => x.reason), ['confidence_low']);
      assert.equal(r.knowledge.length, 1);
      assert.equal(r.knowledge[0].confidence, undefined);
    });
  });
});

// ── Faithful formation (stored source authority + closed quote contract) ──────────────────────────
// The CASES live in the helper (criterion 7: no new `.test.js`), and every stored authority_json in
// them is produced by the REAL shared binder over a well-formed journal row — never hand-written
// 'proved' JSON. The pure fixture models the projection row SHAPE; it claims nothing about storage.
describe('agent-memory faithfulness', () => {
  registerAgentMemoryFaithfulnessContracts({ test: it, assert });
});
